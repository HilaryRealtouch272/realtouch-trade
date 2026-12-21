"""Read-only execution reporter. Never connects to MT5 or places orders."""
import argparse, json, sqlite3, ssl, time, urllib.request
from pathlib import Path

class Reporter:
    def __init__(self, state, chat, send, now=None, account_label=None, execution_mode="demo", main_exit_mode=None,
                 signal_chat=None, send_signal=None, signal_chat_label=None):
        if signal_chat is not None and (execution_mode != 'live' or str(signal_chat) == str(chat)
                                        or send_signal is None or not signal_chat_label):
            raise ValueError('Live broker updates require a separate signal chat and account alias')
        self.db=sqlite3.connect(state,isolation_level=None)
        self.db.execute('pragma synchronous=FULL')
        self.db.execute('create table if not exists notices(id text primary key,status text,message_id integer)')
        self.db.execute('create table if not exists settings(id text primary key,value integer)')
        self.db.execute("insert or ignore into settings values('cutoff',?)",(int(time.time() if now is None else now),))
        self.cutoff=self.db.execute("select value from settings where id='cutoff'").fetchone()[0]
        self.chat=str(chat);self.send=send;self.account_label=account_label
        if execution_mode not in ("demo", "live"): raise ValueError("Unknown execution mode")
        self.mode_label=execution_mode.upper();self.main_exit_mode=main_exit_mode
        self.signal_chat = str(signal_chat) if signal_chat is not None else None
        self.send_signal = send_signal
        self.signal_chat_label = signal_chat_label

    def notice(self, event_key, text, signal_text=None):
        key = self.chat + ':' + event_key
        row=self.db.execute('select status from notices where id=?',(key,)).fetchone()
        mirror_key = self.signal_chat + ':' + event_key if self.signal_chat and signal_text else None
        if row is None:
            # Register both destinations together so a restart between sends can resume the second.
            if mirror_key:
                self.db.execute("insert into notices values(?,'Pending',null),(?,'Pending',null)", (key, mirror_key))
            else:
                self.db.execute("insert into notices values(?,'Pending',null)", (key,))
        delivered = self.deliver(key, self.chat, self.send, text, self.account_label)
        if mirror_key:
            self.deliver(mirror_key, self.signal_chat, self.send_signal, signal_text, self.signal_chat_label)
        return delivered

    def deliver(self, key, chat, send, text, account_label):
        # Persist before network I/O. An ambiguous request is never blindly resent.
        claimed = self.db.execute("update notices set status='Uncertain' where id=? and status='Pending'", (key,))
        if claimed.rowcount == 0:
            row = self.db.execute('select status from notices where id=?', (key,)).fetchone()
            return row is not None and row[0] == 'Delivered'
        try:
            result=send(("🏦 Account: "+account_label+"\n" if account_label else "")+text)
            if result.get('ok') is not True: return False
            message=result['result']
            if str(message['chat']['id'])!=chat: return False
            self.db.execute("update notices set status='Delivered',message_id=? where id=?",(message['message_id'],key))
            print(json.dumps({'delivered':True,'event':key,'messageId':message['message_id'],'chatId':chat}),flush=True)
            return True
        except Exception:
            print('Telegram delivery uncertain; automatic resend withheld.',flush=True)
            return False

    def report(self, rows):
        for r in rows:
            if r['ticket'] is None or r['entry_price'] is None: continue
            entry_key=r['id']+':entry'
            prior=self.db.execute('select status from notices where id=?',(self.chat+':'+entry_key,)).fetchone()
            old=(r['opened_at'] or 0)<self.cutoff
            closed_at = r['closed_at'] if 'closed_at' in r.keys() else None
            if r['status']=='Closed' and not prior and old and (closed_at or 0)<self.cutoff: continue
            s=json.loads(r['payload']); side=('🟢 ' if s['side']=='Long' else '🔴 ')+s['side'].upper()
            title=f'🔄 CURRENT {self.mode_label} POSITION' if old else f'🤖 {self.mode_label} BOT EXECUTION'
            target_label='VTB target' if s['flow']=='vtb' else ('TP2' if self.main_exit_mode=='tp2' else 'TP'+str(int(r['id'].rsplit(':',1)[1])+1))
            if s['flow']=='main' and s.get('targets'):
                target_label='TP'+str(min(range(len(s['targets'])),key=lambda i:abs(s['targets'][i]-r['target']))+1)
            entry=(f"{title} | {s['flow'].upper()} | {r['symbol']} | {side}\n"
                   f"📦 Volume: {r['volume']:.2f} lot\n📍 Filled entry: {r['entry_price']}\n"
                   f"🛑 Stop-loss: {r['stop']}\n🎯 {target_label}: {r['target']}\n🎫 Ticket: {r['ticket']}")
            if old: entry+='\nAlready open; tracking continues on AWS.'
            # A missed or ambiguous entry alert must never suppress a confirmed exit.
            if r['status'] != 'Closed' or not old:
                signal_entry = (f"{title} | {s['flow'].upper()} | {r['symbol']} | {side}\n"
                                f"📍 Broker filled entry: {r['entry_price']}") if not old else None
                self.notice(entry_key, entry, signal_entry)
            if r['status']=='Closed':
                remaining=sum(x['volume'] or 0 for x in rows if x['id'].rsplit(':',1)[0]==r['id'].rsplit(':',1)[0] and x['status']=='Open')
                label=f'💰 {self.mode_label} BOT PARTIAL EXIT' if remaining else f'🏁 {self.mode_label} BOT EXIT'
                reason_code = r['reason'].rsplit('exit reason ', 1)[-1]
                outcome = {
                    '4': f"🛑 Stop-loss filled. Stop level: {r['stop']}",
                    '5': f"🎯 Take-profit filled. {target_label}: {r['target']}",
                    '6': '⚠️ Broker stop-out.',
                    '3': 'Bot exit confirmed.',
                }.get(reason_code, 'Closure confirmed by broker.')
                raw_exit = r['broker_exit'] if 'broker_exit' in r.keys() else None
                exit_details = json.loads(raw_exit) if raw_exit else {}
                fill = exit_details.get('price')
                fill_line = f"\nFinal fill: {exit_details['volume']:.8g} lot at {fill:.12g}" if fill is not None else ""
                text=(f"{label} | {s['flow'].upper()} | {r['symbol']} | {side}\n"
                      f"{outcome}{fill_line}\n"
                      f"💵 Net P/L for position: {r['pnl']:+.2f} USD\n🎫 Ticket: {r['ticket']}\nRemaining tracked volume: {remaining:.2f} lot")
                signal_fill = f"\nFinal fill price: {fill:.12g}" if fill is not None else ""
                signal_exit = f"{label} | {s['flow'].upper()} | {r['symbol']} | {side}\n{outcome}{signal_fill}"
                if remaining:
                    signal_exit = (f"🎯 MAIN | {r['symbol']} | TP1 reached"
                                   if s['flow'] == 'main' and reason_code == '5' and target_label == 'TP1' else None)
                self.notice(r['id']+':closed', text, signal_exit)
            elif r['status']=='Uncertain':
                self.notice(r['id']+':review',f"⚠️ {self.mode_label} BOT TRACKING REVIEW | {r['symbol']}\nTicket: {r['ticket']}\n{r['reason']}\nBroker closure has not been confirmed.")

    def report_tp1(self, rows):
        for key, payload in rows:
            event = json.loads(payload)
            text = (f"💰 {self.mode_label} BOT PARTIAL EXIT | MAIN | {event['symbol']} | TP1\n"
                    f"Broker confirmed {event['closedLots']:.2f} lot closed at {event['fillPrice']:.8g}.\n"
                    f"Remaining after TP1: {event['remainingLots']:.2f} lot\n"
                    f"🎫 Ticket: {event['positionTicket']}")
            signal_text = f"🎯 MAIN | {event['symbol']} | TP1 reached"
            self.notice(key, text, signal_text)

    def report_rejections(self, rows):
        from datetime import datetime
        for row in rows:
            if row['status'] not in ('Rejected','PendingEntry'): continue
            s=json.loads(row['payload'])
            qualified=datetime.fromisoformat(s['qualifiedAtUtc'].replace('Z','+00:00')).timestamp()
            if qualified < self.cutoff: continue  # Never broadcast old missed history on installation.
            waiting=row['status']=='PendingEntry'
            label='⏳ '+self.mode_label+' BOT WAITING FOR ENTRY' if waiting else '⚠️ '+self.mode_label+' BOT ENTRY SKIPPED'
            message=(f"{label} | {s['flow'].upper()} | {s['symbol']}\n"
                     f"Direction: {s['side'].upper()} | Signal entry: {s['entry']}\n"
                     f"Reason: {row['reason'][:800]}\nNo broker fill was confirmed for this signal.")
            if waiting:message+='\nWill recheck while the signed instruction remains active.'
            self.notice(row['id']+(':waiting' if waiting else ':rejected'),message)

def main():
    p=argparse.ArgumentParser();p.add_argument('--config',required=True);p.add_argument('--once',action='store_true');a=p.parse_args()
    c=json.loads(Path(a.config).read_text(encoding='utf-8-sig'))
    assert str(c['chatId'])=='-5446001871','Unexpected beta destination'
    context=ssl.create_default_context(cafile=c['caBundle'])
    def send(chat, text):
        body=json.dumps({'chat_id':chat,'text':text}).encode()
        req=urllib.request.Request('https://api.telegram.org/bot'+c['botToken']+'/sendMessage',data=body,headers={'Content-Type':'application/json'})
        with urllib.request.urlopen(req,timeout=20,context=context) as response: return json.load(response)
    import msvcrt
    with open(c['receiptDatabase']+'.lock','a+b') as lock:
        lock.seek(0);msvcrt.locking(lock.fileno(),msvcrt.LK_NBLCK,1)
        signal_chat = c.get('signalChatId')
        reporter=Reporter(c['receiptDatabase'],c['chatId'],lambda text: send(c['chatId'], text),
                          account_label=c.get('accountLabel'),execution_mode=c.get('executionMode','demo'),
                          main_exit_mode=c.get('mainExitMode'),signal_chat=signal_chat,
                          send_signal=lambda text: send(signal_chat, text), signal_chat_label=c.get('signalChatAccountAlias'))
        while True:
            try:
                db=sqlite3.connect('file:'+Path(c['executionDatabase']).as_posix()+'?mode=ro',uri=True);db.row_factory=sqlite3.Row
                rows=db.execute("""select legs.*, signals.payload, meta.value as broker_exit
                    from legs join signals on signals.id=legs.signal_id
                    left join meta on meta.key='broker-exit:' || legs.id
                    where legs.status in ('Open','Closed','Uncertain')
                    order by legs.opened_at, legs.id""").fetchall()
                rejected=db.execute("select id,payload,status,reason from signals where status IN ('Rejected','PendingEntry')").fetchall()
                tp1=db.execute("select key,value from meta where key glob 'main-tp1-confirmed:*'").fetchall()
                db.close()
                reporter.report_tp1(tp1)
                reporter.report(rows)
                reporter.report_rejections(rejected)
            except Exception: print('Reporter check failed; execution worker is unaffected.',flush=True)
            if a.once: break
            time.sleep(5)
if __name__=='__main__':main()
