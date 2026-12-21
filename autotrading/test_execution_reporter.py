import json,tempfile,unittest
from pathlib import Path
from execution_reporter import Reporter
class ReportingTests(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.path=Path(self.tmp.name)/'r.db';self.sent=[]
  self.row=dict(id='main:one:0',ticket=123,entry_price=100,opened_at=101,status='Open',payload=json.dumps(dict(side='Long',flow='main')),symbol='BTCUSDm',volume=.01,stop=90,target=110,pnl=5,reason='Confirmed broker exit')
 def tearDown(self):self.tmp.cleanup()
 def sender(self,text):
  self.sent.append(text);return dict(ok=True,result=dict(message_id=len(self.sent),chat=dict(id=-5446001871)))
 def test_entry_before_close_and_restart_dedup(self):
  r=Reporter(self.path,-5446001871,self.sender,100);r.report([self.row]);r.db.close()
  r=Reporter(self.path,-5446001871,self.sender,200);self.row['status']='Closed';r.report([self.row]);r.report([self.row]);r.db.close()
  self.assertEqual(2,len(self.sent));self.assertIn('EXECUTION',self.sent[0]);self.assertIn('EXIT',self.sent[1])
 def test_uncertain_entry_is_not_retried_and_does_not_suppress_exit(self):
  def lost(text):self.sent.append(text);raise TimeoutError()
  r=Reporter(self.path,-5446001871,lost,100);r.report([self.row]);r.db.close()
  r=Reporter(self.path,-5446001871,self.sender,200)
  self.row.update(status='Closed', reason='Confirmed from broker deals; exit reason 4')
  r.report([self.row]);r.report([self.row]);r.db.close()
  self.assertEqual(2,len(self.sent));self.assertIn('Stop-loss filled',self.sent[1])
 def test_old_position_that_closes_after_cutoff_reports_broker_fill(self):
  self.row.update(status='Closed', closed_at=201, reason='Confirmed from broker deals; exit reason 5',
                  broker_exit=json.dumps(dict(price=110.05,volume=.01)))
  r=Reporter(self.path,-5446001871,self.sender,200)
  r.report([self.row]);r.report([self.row]);r.db.close()
  self.assertEqual(1,len(self.sent))
  self.assertIn('Take-profit filled',self.sent[0])
  self.assertIn('0.01 lot at 110.05',self.sent[0])
  self.assertIn('TP1: 110',self.sent[0])
  self.assertNotIn('Stop level',self.sent[0])
 def test_main_stop_after_tp1_does_not_label_exit_tp2(self):
  self.row.update(status='Closed', symbol='XAUUSDm', target=3653.672, stop=3637.884, pnl=-13.19,
                  reason='Confirmed from broker deals; exit reason 4',
                  broker_exit=json.dumps(dict(price=3637.880, volume=.02)),
                  payload=json.dumps(dict(side='Long', flow='main', targets=[3646.42,3653.672])))
  reporter=Reporter(self.path,-5446001871,self.sender,100,execution_mode='live')
  try:
   reporter.report([self.row])
   self.assertIn('TP2: 3653.672',self.sent[0])
   self.assertIn('Stop-loss filled. Stop level: 3637.884',self.sent[1])
   self.assertIn('Final fill: 0.02 lot at 3637.88',self.sent[1])
   self.assertIn('Net P/L for position: -13.19 USD',self.sent[1])
   self.assertNotIn('TP2',self.sent[1])
  finally:
   reporter.db.close()
 def test_account_label_keeps_existing_delivery_identity(self):
  r=Reporter(self.path,-5446001871,self.sender,100,account_label='MAIN demo 7331');r.report([self.row]);r.db.close()
  r=Reporter(self.path,-5446001871,self.sender,100,account_label='MAIN demo 7331');r.report([self.row]);r.db.close()
  self.assertEqual(1,len(self.sent));self.assertIn('Account: MAIN demo 7331',self.sent[0])
 def test_signal_chat_uses_same_broker_events_without_private_details(self):
  mirrored = []
  def send_signal(text):
   mirrored.append(text)
   return dict(ok=True,result=dict(message_id=len(mirrored),chat=dict(id=-42)))
  settings = dict(account_label='REAL 999999', execution_mode='live', signal_chat=-42,
                  send_signal=send_signal, signal_chat_label='Live A')
  tp1 = [('main-tp1-confirmed:main:one:0', json.dumps(dict(
      symbol='BTCUSDm', closedLots=.01, remainingLots=.02, fillPrice=105, positionTicket=123)))]
  reporter = Reporter(self.path,-5446001871,self.sender,100,**settings)
  reporter.report([self.row]);reporter.report_tp1(tp1)
  self.row.update(status='Closed', reason='Confirmed from broker deals; exit reason 4')
  reporter.report([self.row]);reporter.db.close()
  reporter = Reporter(self.path,-5446001871,self.sender,100,**settings)
  reporter.report_tp1(tp1);reporter.report([self.row]);reporter.db.close()
  self.assertEqual(3,len(self.sent))
  self.assertEqual(3,len(mirrored))
  self.assertIn('LIVE BOT PARTIAL EXIT',self.sent[1])
  self.assertIn('Broker confirmed 0.01 lot closed at 105.',self.sent[1])
  self.assertEqual('🏦 Account: Live A\n🎯 MAIN | BTCUSDm | TP1 reached',mirrored[1])
  for beta, signal, event in zip(self.sent, mirrored, ('BOT EXECUTION', 'TP1', 'Stop-loss filled')):
   self.assertIn(event,beta)
   self.assertIn(event,signal)
   self.assertIn('Account: Live A',signal)
   for private_detail in ('REAL 999999', 'Ticket:', 'P/L', 'lot'):
    self.assertNotIn(private_detail,signal)
 def test_signal_chat_uses_tp1_milestone_for_legacy_split_trade(self):
  mirrored = []
  def send_signal(text):
   mirrored.append(text)
   return dict(ok=True,result=dict(message_id=len(mirrored),chat=dict(id=-42)))
  self.row.update(status='Closed', reason='Confirmed from broker deals; exit reason 5')
  tp2_row = dict(self.row, id='main:one:1', status='Open', target=120, ticket=124)
  reporter = Reporter(self.path,-5446001871,self.sender,100,execution_mode='live',
                      signal_chat=-42,send_signal=send_signal,signal_chat_label='Live A')
  reporter.report([self.row,tp2_row]);reporter.db.close()
  self.assertIn('LIVE BOT PARTIAL EXIT',self.sent[1])
  self.assertEqual('🏦 Account: Live A\n🎯 MAIN | BTCUSDm | TP1 reached',mirrored[1])
 def test_signal_chat_enablement_does_not_replay_existing_beta_receipts(self):
  reporter = Reporter(self.path,-5446001871,self.sender,100,execution_mode='live')
  reporter.report([self.row]);reporter.db.close()
  mirrored = []
  reporter = Reporter(self.path,-5446001871,self.sender,100,execution_mode='live',
                      signal_chat=-42,send_signal=mirrored.append,signal_chat_label='Live A')
  reporter.report([self.row]);reporter.db.close()
  self.assertEqual(1,len(self.sent))
  self.assertEqual([],mirrored)
 def test_old_closed_history_not_broadcast(self):
  self.row['status']='Closed';r=Reporter(self.path,-5446001871,self.sender,200);r.report([self.row]);r.db.close();self.assertEqual([],self.sent)
 def test_live_main_tp2_label_is_not_demo_or_tp1(self):
  self.row['target']=120
  r=Reporter(self.path,-5446001871,self.sender,100,execution_mode='live',main_exit_mode='tp2');r.report([self.row]);r.db.close()
  self.assertIn('LIVE BOT EXECUTION',self.sent[0]);self.assertIn('TP2: 120',self.sent[0]);self.assertNotIn('DEMO',self.sent[0])
 def test_old_tp2_position_keeps_its_label_after_split_profile_update(self):
  self.row['target']=120
  self.row['payload']=json.dumps(dict(side='Long',flow='main',targets=[110,120,130]))
  r=Reporter(self.path,-5446001871,self.sender,100,execution_mode='live',main_exit_mode='tp1_tp2');r.report([self.row]);r.db.close()
  self.assertIn('TP2: 120',self.sent[0]);self.assertNotIn('TP1: 120',self.sent[0])
 def test_rejected_entry_notice_is_explicit_and_durable(self):
  row=dict(id='main:skip',status='Rejected',reason='Broker entry has drifted too far',payload=json.dumps(dict(flow='main',symbol='GBP/USD',side='Long',entry=1.30938,qualifiedAtUtc='2026-11-27T01:31:30Z')))
  r=Reporter(self.path,-5446001871,self.sender,100,execution_mode='live');r.report_rejections([row]);r.db.close()
  r=Reporter(self.path,-5446001871,self.sender,100,execution_mode='live');r.report_rejections([row]);r.db.close()
  self.assertEqual(1,len(self.sent));self.assertIn('ENTRY SKIPPED',self.sent[0]);self.assertIn('No broker fill',self.sent[0]);self.assertNotIn('BOT EXECUTION',self.sent[0])
 def test_old_rejections_are_not_replayed(self):
  row=dict(id='main:old',status='Rejected',reason='expired',payload=json.dumps(dict(qualifiedAtUtc='1970-01-01T00:00:01Z')))
  r=Reporter(self.path,-5446001871,self.sender,100);r.report_rejections([row]);r.db.close();self.assertEqual([],self.sent)
 def test_waiting_for_zone_notice_does_not_claim_execution_or_final_rejection(self):
  row=dict(id='main:wait',status='PendingEntry',reason='Broker entry is outside the qualified zone',payload=json.dumps(dict(flow='main',symbol='GBP/USD',side='Long',entry=1.30938,qualifiedAtUtc='2026-11-27T01:31:30Z')))
  r=Reporter(self.path,-5446001871,self.sender,100);r.report_rejections([row]);r.report_rejections([row]);r.db.close()
  self.assertEqual(1,len(self.sent));self.assertIn('WAITING FOR ENTRY',self.sent[0]);self.assertIn('Will recheck',self.sent[0]);self.assertNotIn('ENTRY SKIPPED',self.sent[0])
if __name__=='__main__':unittest.main()
