"""Signed feed -> simulated broker -> simulated Telegram. Never connects to MT5."""
import base64
from datetime import timedelta
import hashlib
import hmac
import io
import json
from pathlib import Path
import tempfile
import unittest

from exness_worker import Store, Worker, Blocked
from execution_reporter import Reporter
from signal_feed import DOMAIN, EXPECTED_URL, SignedSignalFeed
from test_exness_worker import Broker, NOW, signal, NS

KEY = "telegram-execution-unit-test-key-" * 2


class TelegramExecutionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.db = Store(self.root / "execution.sqlite3")
        self.mt = Broker()
        c = json.loads(Path(__file__).with_name("config.example.json").read_text())
        c.update(expectedLogin=123, expectedServer="Exness-MT5Trial", sizingMode="fixed",
                 fixedLots=.01, mainFixedLots=.01, mainExitMode="tp2", entryExecutionPolicy="telegram",
                 symbols={"GBP/USD":"GBPUSDm"}, remoteFeedUrl=EXPECTED_URL, remoteFeedKey=KEY)
        self.source = SignedSignalFeed(c, self.root / "feed-status.json")
        self.worker = Worker(self.mt, c, self.db, self.source)
        self.mt.info.trade_tick_size = .00001
        self.mt.info.point = .00001
        self.mt.info.digits = 5
        self.mt.tick.ask = 1.30948
        self.mt.tick.bid = 1.30938
        self.s = signal("main")
        self.s.update(symbol="GBP/USD", entry=1.30938, zoneMin=1.30926369026, zoneMax=1.30949630974,
                      stop=1.30878, targets=[1.30950, 1.30952, 1.30954],
                      qualifiedAtUtc=(NOW-timedelta(hours=1)).isoformat(),
                      telegramDeliveredAtUtc=(NOW-timedelta(hours=1)+timedelta(seconds=1)).isoformat(),
                      notificationId="telegram-entry", entryPolicy="telegram", contractVersion=2,
                      closeByUtc=(NOW+timedelta(days=1)).isoformat(),
                      entryDeadlineUtc=(NOW+timedelta(days=1)).isoformat())

    def tearDown(self):
        self.db.db.close()
        self.temp.cleanup()

    def publish(self, signals, now=NOW):
        payload=json.dumps(dict(version=1, generatedAtUtc=now.isoformat(), signals=[], telegramSignals=signals)).encode()
        body=json.dumps(dict(payload=base64.b64encode(payload).decode(),
                             signature=hmac.new(KEY.encode(),DOMAIN+payload,hashlib.sha256).hexdigest())).encode()
        self.source.opener.open=lambda *a, **k: io.BytesIO(body)
        self.source.next_poll=0

    def test_signed_telegram_entry_fills_once_without_extra_filters_and_reports_broker_fill(self):
        self.publish([self.s])
        self.worker.cycle(self.root/"spool",NOW)
        self.worker.cycle(self.root/"spool",NOW)
        self.assertEqual(1,len(self.mt.sent))
        order=self.mt.sent[0]
        self.assertEqual((.01,1.30878,1.30952),tuple(order[k] for k in ("volume","sl","tp")))
        self.assertGreater(self.mt.tick.ask-self.mt.tick.bid, .1*abs(self.s['entry']-self.s['stop']))
        self.assertLess((order['tp']-order['price'])/(order['price']-order['sl']),.8)
        sent=[]
        def send(text):
            sent.append(text)
            return dict(ok=True,result=dict(message_id=len(sent),chat=dict(id=-5446001871)))
        reporter=Reporter(self.root/"notices.sqlite3",-5446001871,send,NOW.timestamp()-7200,
                          execution_mode="demo",main_exit_mode="tp2")
        rows=self.db.db.execute("select legs.*,signals.payload from legs join signals on legs.signal_id=signals.id").fetchall()
        reporter.report(rows);reporter.report(rows);reporter.db.close()
        self.assertEqual(1,len(sent));self.assertIn('BOT EXECUTION',sent[0]);self.assertIn('TP2',sent[0])

    def test_outside_zone_waits_then_fills_when_price_returns_without_entry_timer(self):
        self.mt.tick.ask=1.3097;self.mt.tick.bid=1.3096
        self.publish([self.s]);self.worker.cycle(self.root/'spool',NOW)
        self.assertEqual([],self.mt.sent)
        self.assertEqual('PendingEntry',self.db.db.execute('select status from signals').fetchone()[0])
        later=NOW+timedelta(minutes=30)
        self.mt.tick.ask=1.30948;self.mt.tick.bid=1.30938;self.mt.tick.time=later.timestamp()
        self.publish([self.s],later);self.worker.cycle(self.root/'spool',later)
        self.assertEqual(1,len(self.mt.sent))

    def test_closed_instruction_cancels_pending_entry_even_with_spool_file_present(self):
        self.mt.tick.ask=1.3097;self.mt.tick.bid=1.3096
        self.publish([self.s]);self.worker.cycle(self.root/'spool',NOW)
        self.mt.tick.ask=1.30948;self.mt.tick.bid=1.30938
        self.publish([]);self.worker.cycle(self.root/'spool',NOW)
        self.assertEqual([],self.mt.sent)
        self.assertEqual('Rejected',self.db.db.execute('select status from signals').fetchone()[0])

    def test_old_ledger_or_unannounced_signal_is_not_imported(self):
        old=dict(self.s);old.pop('entryPolicy');old.pop('contractVersion')
        unannounced=dict(self.s);unannounced.pop('telegramDeliveredAtUtc')
        self.publish([old,unannounced]);self.worker.cycle(self.root/'spool',NOW)
        self.assertEqual([],self.mt.sent)

    def test_unavailable_or_outdated_snapshot_cannot_authorize_an_order(self):
        self.publish([self.s],NOW-timedelta(minutes=21))
        self.worker.cycle(self.root/'spool',NOW)
        self.assertEqual([],self.mt.sent)
        self.assertFalse(self.source.is_current(NOW))

    def test_signed_snapshot_remains_current_between_regular_fifteen_minute_scans(self):
        self.publish([self.s],NOW-timedelta(minutes=12))
        self.worker.cycle(self.root/'spool',NOW)
        self.assertEqual(1,len(self.mt.sent))

    def test_vtb_telegram_instruction_has_no_extra_drift_spread_or_reward_filter(self):
        self.worker.c['symbols']['BTC/USDT']='BTCUSDm'
        self.mt.info.trade_tick_size=.01;self.mt.info.point=.01;self.mt.info.digits=2
        self.mt.tick.ask=119;self.mt.tick.bid=117
        s=dict(self.s);s.update(id='vtb:new',flow='vtb',symbol='BTC/USDT',entry=100,
                               zoneMin=100,zoneMax=100,stop=90,targets=[120])
        self.publish([s]);self.worker.cycle(self.root/'spool',NOW)
        self.assertEqual(1,len(self.mt.sent))
        self.assertEqual((.01,90,120),tuple(self.mt.sent[0][k] for k in ('volume','sl','tp')))

    def test_local_payload_cannot_override_current_signed_instruction(self):
        self.publish([self.s]);self.source.sync(self.root/'spool',NOW,__import__('exness_worker').validate_intent)
        p=next((self.root/'spool').glob('*.json'))
        changed=dict(self.s);changed['stop']=1.30;p.write_text(json.dumps(changed))
        self.worker.cycle(self.root/'spool',NOW)
        self.assertEqual([],self.mt.sent)

    def test_explicit_broker_minimum_010_fills_main_and_vtb_once(self):
        self.worker.c['allowBrokerMinimum010'] = True
        self.mt.info.volume_min = .10
        self.mt.info.volume_step = .10
        self.publish([self.s])
        self.worker.cycle(self.root/'spool', NOW)
        self.worker.cycle(self.root/'spool', NOW)
        self.assertEqual([.10], [r['volume'] for r in self.mt.sent])
        self.assertEqual((self.s['stop'], self.s['targets'][1]),
                         (self.mt.sent[0]['sl'], self.mt.sent[0]['tp']))
        self.worker.c['symbols']['BTC/USDT'] = 'BTCUSDm'
        s = dict(self.s, id='vtb:minimum', flow='vtb', symbol='BTC/USDT', targets=[self.s['targets'][1]])
        self.publish([s])
        self.worker.cycle(self.root/'spool', NOW)
        self.worker.cycle(self.root/'spool', NOW)
        self.assertEqual([.10, .10], [r['volume'] for r in self.mt.sent])

    def test_broker_minimum_010_option_preserves_001_when_supported(self):
        self.worker.c['allowBrokerMinimum010'] = True
        self.publish([self.s])
        self.worker.cycle(self.root/'spool', NOW)
        self.assertEqual([.01], [r['volume'] for r in self.mt.sent])

    def test_broker_minimum_above_010_is_not_accepted(self):
        self.worker.c['allowBrokerMinimum010'] = True
        self.mt.info.volume_min = .20
        self.publish([self.s])
        self.worker.cycle(self.root/'spool', NOW)
        self.assertEqual([], self.mt.sent)

    def test_broker_minimum_010_requires_explicit_opt_in(self):
        self.mt.info.volume_min = .10
        self.publish([self.s])
        self.worker.cycle(self.root/'spool', NOW)
        self.assertEqual([], self.mt.sent)

    def test_other_pair_pending_order_does_not_block_this_signal(self):
        self.mt.orders_get=lambda:[NS(symbol='EURUSDm')]
        self.publish([self.s]);self.worker.cycle(self.root/'spool',NOW)
        self.assertEqual(1,len(self.mt.sent))

    def enable_market_entry(self):
        self.worker.c['mainEntryPolicy']='market'
        self.worker=Worker(self.mt,self.worker.c,self.db,self.source)
        self.s['targets']=[1.30998,1.3109,1.31242]
        self.mt.tick.ask=1.3097;self.mt.tick.bid=1.3096

    def test_market_policy_submits_immediately_outside_zone_once_with_original_sl_tp2(self):
        self.enable_market_entry();self.publish([self.s])
        self.worker.cycle(self.root/'spool',NOW);self.worker.cycle(self.root/'spool',NOW)
        self.assertEqual(1,len(self.mt.sent))
        order=self.mt.sent[0]
        self.assertGreater(order['price'],self.s['zoneMax'])
        self.assertEqual((.01,1.3097,1.30878,1.3109),tuple(order[k] for k in ('volume','price','sl','tp')))

    def test_market_policy_still_submits_after_quote_moves_farther_outside_zone(self):
        self.enable_market_entry()
        original=self.mt.order_check;calls=0
        def check(request):
            nonlocal calls
            calls+=1;result=original(request)
            if calls==1:self.mt.tick.ask=1.3098;self.mt.tick.bid=1.3097
            return result
        self.mt.order_check=check;self.publish([self.s]);self.worker.cycle(self.root/'spool',NOW)
        self.assertEqual(1,len(self.mt.sent));self.assertEqual(1.3098,self.mt.sent[0]['price'])

    def test_market_policy_rebases_crossed_tp2_and_keeps_valid_stop(self):
        self.enable_market_entry();self.mt.tick.ask=1.311;self.mt.tick.bid=1.31099
        self.publish([self.s]);self.worker.cycle(self.root/'spool',NOW)
        order, = self.mt.sent
        self.assertEqual((1.311, 1.30878, 1.31252), tuple(order[k] for k in ('price', 'sl', 'tp')))
        self.assertEqual(order['tp'], self.db.db.execute('select target from legs').fetchone()[0])

    def test_market_fallback_cannot_submit_below_the_signed_tp2_minimum(self):
        self.enable_market_entry()
        self.mt.tick.ask, self.mt.tick.bid = 1.311, 1.31099
        self.s['minimumRewardRisk'] = 2
        self.publish([self.s])
        self.worker.cycle(self.root/'spool', NOW)
        self.assertEqual([], self.mt.sent)
        self.assertIn('0.68R is below the 2R minimum', self.db.db.execute('select reason from signals').fetchone()[0])

    def test_market_fallback_refreshes_crossed_stop_and_target_distances_for_short(self):
        self.enable_market_entry()
        self.s.update(side='Short', entry=1.27375, zoneMin=1.27350, zoneMax=1.27402,
                      stop=1.27441, targets=[1.27310, 1.27309, 1.27170])
        self.mt.tick.bid, self.mt.tick.ask = 1.27445, 1.27447
        original = self.mt.order_check
        def check(request):
            result = original(request)
            if request['price'] == 1.27445:
                self.mt.tick.bid, self.mt.tick.ask = 1.27449, 1.27451
            return result
        self.mt.order_check = check
        self.publish([self.s])
        self.worker.cycle(self.root/'spool', NOW)
        order, = self.mt.sent
        self.assertEqual((1.27449, 1.27515, 1.27383), tuple(order[k] for k in ('price', 'sl', 'tp')))

    def test_market_fallback_retries_only_preflight_invalid_stops_at_full_tp2(self):
        self.enable_market_entry()
        self.worker.c.update(mainExitMode='partial_tp1', mainTp1Lots=.01, mainFixedLots=.02)
        replies = iter([NS(retcode=10016), NS(retcode=0), NS(retcode=0)])
        self.mt.order_check = lambda _: next(replies)
        self.publish([self.s])
        self.worker.cycle(self.root/'spool', NOW)
        order, = self.mt.sent
        self.assertEqual((.02, 1.31122), (order['volume'], order['tp']))
        self.assertIsNone(self.db.db.execute("select value from meta where key like 'main-tp1:%'").fetchone())
        rows = self.db.db.execute("""SELECT legs.*, signals.payload, meta.value AS fallback_entry
            FROM legs JOIN signals ON signals.id=legs.signal_id
            JOIN meta ON meta.key='fallback-entry:' || legs.id""").fetchall()
        sent = []
        def send(message):
            sent.append(message)
            return dict(ok=True, result=dict(message_id=1, chat=dict(id=-5446001871)))
        reporter = Reporter(self.root / 'notices.sqlite3', -5446001871, send, NOW.timestamp() - 60)
        reporter.report(rows)
        reporter.report(rows)
        reporter.db.close()
        alert, = sent
        self.assertIn('FALLBACK EXECUTION', alert)
        self.assertIn('Fallback TP2: 1.31122', alert)

    def test_market_entry_is_not_enabled_in_legacy_configuration(self):
        self.worker.c.update(mainEntryPolicy='market',entryExecutionPolicy='legacy')
        with self.assertRaisesRegex(Blocked,'signed Telegram'):Worker(self.mt,self.worker.c,self.db,self.source)

    def test_removed_filters_do_not_require_unused_threshold_configuration(self):
        for key in ('maxEntryDriftR','maxSpreadR','minimumRewardRisk'):self.worker.c.pop(key)
        self.worker=Worker(self.mt,self.worker.c,self.db,self.source)
        self.publish([self.s]);self.worker.cycle(self.root/'spool',NOW)
        self.assertEqual(1,len(self.mt.sent))

    def test_same_pair_pending_order_still_prevents_duplicate_exposure(self):
        self.mt.orders_get=lambda:[NS(symbol='GBPUSDm')]
        self.publish([self.s]);self.worker.cycle(self.root/'spool',NOW)
        self.assertEqual([],self.mt.sent)

    def test_telegram_policy_uses_actual_free_margin_without_extra_ten_percent_reserve(self):
        self.mt.a.margin_free=10.5  # Simulated required margin is 10.
        self.publish([self.s]);self.worker.cycle(self.root/'spool',NOW)
        self.assertEqual(1,len(self.mt.sent))


if __name__ == '__main__':
    unittest.main()
