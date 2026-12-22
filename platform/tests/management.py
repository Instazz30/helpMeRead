"""C1-C4. Only a disposable hmrstage* database, synthetic users and a loopback model double."""
import base64
import hmac
import json
import os
import re
import struct
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from uuid import uuid4
from account_security import Agent, ThreadingHTTPServer, configure, sql
from account_recovery import elapse, failed_login
from integration import sample_password, Client
from reading_progress import snapshot
from test_mail import receive, directory
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from deployment import operate


def otp(secret, delta=0):
    digest=hmac.digest(base64.b32decode(secret),struct.pack('>Q',int(time.time())//30+delta),'sha1')
    return f'{(struct.unpack_from(">I",digest,digest[-1]&15)[0]&0x7fffffff)%1000000:06}'


class User:
    def __init__(self):
        self.password=sample_password()
        self.email=uuid4().hex+'@example.invalid'
        self.client=Client()
        self.client.register(dict(email=self.email,password=self.password,displayName='private-display'))
        self.login()
        self.uid=self.client.account_id
        self.number=self.client.request('GET','/me')['readerId']

    def login(self):
        self.client=Client()
        self.client.login(self.email,self.password)

    def do(self,action,expected=200,**params):
        return self.client.request('POST','/admin/action',dict(action=action,reason='risk',**params),status=expected)

    def target(self,other):
        return self.do('lookup',query=other.number)

    def act(self,action,other,**options):
        return self.do(action,query=other.number,stamp=self.target(other)['stamp'],**options)

    def bind(self,code='',recovery=None):
        result=self.do('recover' if recovery else 'setup',password=self.password,deployment=code,backup=recovery or '')
        self.secret=result['secret']
        self.backup=result['backup']
        self.do('status',403)
        previous=otp(self.secret,-1)
        self.do('accept',password=self.password,backup=self.backup,code=previous)
        self.do('enter',403,password=self.password,code=previous)
        self.enter()

    def enter(self,delta=0):
        self.do('enter',password=self.password,code=otp(self.secret,delta))


def check_permissions(master,helper,officer,reader,job):
    # Independent expectations for the HTTP boundary. A denied action must not reach
    # target validation, create a case or change the reader's account.
    personal='setup accept recover enter leave leaveAll status result'.split()
    shared='lookup forgot task'.split()
    security='events signout freeze unfreeze disable enable openCase updateCase cases audit'.split()
    supervisor='grant revoke quota policy overview invite withdraw invitation retry'.split()
    for actor,blocked in [(reader,personal+shared+security+supervisor),
                          (helper,security+supervisor),(officer,supervisor)]:
        for action in blocked:
            actor.do(action,403,query=reader.number)
    for actor in (master,helper,officer):
        actor.do('unknownAction',403)
        actor.do('lookup',403,query=actor.number)
        actor.client.request('POST','/admin/action',dict(action='lookup',query=reader.number),status=400)
        assert actor.do('task',job=job)['job']==int(job)
        assert actor.target(reader)['reader']==reader.number
    assert sql(f"SELECT account_state FROM users WHERE id='{reader.uid}'")=='active'
    assert sql(f"SELECT COUNT(*) FROM admin_cases WHERE user_id='{reader.uid}'")=='0'
    denial=master.do('audit',actor=helper.uid,action_name='freeze',outcome='denied')[0]
    assert denial['reason']=='risk' and denial['authority']=='support'
    helper.do('lookup',403,query=officer.number)
    officer.do('lookup',403,query=helper.number)
    master.act('freeze',officer,expected=403)
    master.act('quota',helper,days='1',storage='1',daily='1',expected=403)
    master.act('revoke',reader,expected=403)
    assert master.target(officer)['role']=='security'
    assert master.target(helper)['role']=='support'
    for actor in (officer,master):
        assert isinstance(actor.act('events',reader),list)
        receipt=actor.act('openCase',reader)['receipt']
        assert any(row['receipt']==receipt for row in actor.do('cases'))
        actor.act('updateCase',reader,case=receipt,status='resolved')
        assert actor.do('audit',receipt=receipt)[0]['action']=='openCase'
    grant=master.do('audit',action_name='grant',outcome='ok')[0]['receipt']
    assert not officer.do('audit',receipt=grant)
    assert not sql(f"SELECT 1 FROM admin_audit WHERE actor='{reader.uid}' AND outcome='ok'")
    print('D2.1 reader and staff permissions, target restrictions, cases and audit scope passed')


def run(agent):
    refs=[str(uuid4()),str(uuid4())]
    master=User()
    first=sql('SELECT initialized FROM admin_policy')=='0'
    _,token=operate('bootstrap' if first else 'successor',master.uid,[] if first else refs)
    try:
        operate('bootstrap',str(uuid4()))
        raise AssertionError('bootstrap reopened')
    except ValueError:
        pass
    master.do('setup',403,password=master.password,deployment='invalid')
    master.bind(token)
    master.client.request('DELETE','/me',dict(password=master.password),status=409)
    master.client.request('POST','/me/password',dict(password=master.password,next=sample_password()),status=403)
    elapse(master.email)
    master.client.request('POST','/auth/forgot',dict(email=master.email))
    master.client.request('POST','/auth/reset',dict(token=receive(master.email,'reset'),password=sample_password()),status=403)
    if first:
        def try_remove(_):
            try:
                operate('revoke',master.uid,refs)
                return False
            except ValueError:
                return True
        with ThreadPoolExecutor(2) as pool:
            assert all(pool.map(try_remove,range(2)))
        print("C2 concurrent attempts to remove the only super administrator denied")
    helper,officer,reader=User(),User(),User()
    reader.do('lookup',403,query=master.number)
    reader.do('enter',403,password=reader.password)
    master.act('grant',reader,role='super',days='1',expected=403)
    for user,role in [(helper,'support'),(officer,'security')]:
        master.act('grant',user,role=role,days='5')
        user.bind()
    officer.do('lookup',403,query=master.number)
    officer.do('freeze',403,query=master.number,stamp='bad')
    assert helper.act('freeze',reader,expected=403)['code']=='ADMIN_FORBIDDEN'
    helper.act('forgot',reader,address=helper.email,expected=403)
    elapse(reader.email)
    helper.act('forgot',reader)
    assert receive(reader.email,'reset')
    content=b'# synthetic-private'
    doc=reader.client.upload('private-name.md',content)['id']
    snap=snapshot(reader.client,doc)
    file='/documents/'+doc+'/reader/file'
    master.client.request('GET',file,raw=True,status=404)
    assert sql(f"SELECT COUNT(*) FROM admin_audit WHERE actor='{master.uid}' AND action_name='resource' AND outcome='denied'")=='1'
    result=helper.do('lookup',query=reader.email)
    assert '***' in result['email'] and reader.email not in json.dumps(result)
    assert not any(value in json.dumps([result,master.do('audit')]) for value in [reader.email,'private-display','synthetic-private','private-name',master.secret,master.backup])
    print('C1 role matrix, original file denial, masked lookup, recovery destination and audit passed')
    check_permissions(master,helper,officer,reader,str(snap['version_id']))

    remote=Client()
    remote.login(master.email,master.password)
    remote.request('POST','/admin/action',dict(action='overview'),status=403)
    sql(f"UPDATE admin_modes SET touched=UTC_TIMESTAMP()-INTERVAL 16 MINUTE WHERE user_id='{helper.uid}'")
    helper.do('lookup',403,query=reader.number)
    helper.enter(1)
    sql(f"UPDATE admin_modes SET started=UTC_TIMESTAMP()-INTERVAL 6 MINUTE WHERE user_id='{helper.uid}'")
    helper.act('forgot',reader,expected=403)
    sql(f"UPDATE admin_modes SET started=UTC_TIMESTAMP()-INTERVAL 3 HOUR WHERE user_id='{helper.uid}'")
    helper.do('status',403)
    sql(f"UPDATE admin_seats SET valid_until=UTC_TIMESTAMP()-INTERVAL 1 SECOND WHERE user_id='{helper.uid}'")
    helper.do('status',403)
    assert not helper.client.request('GET','/me/security')['management']
    master.act('grant',helper,role='support',days='2')
    pending=master.target(helper)['stamp']
    master.do('revoke',query=helper.number,stamp=pending)
    assert master.do('revoke',409,query=helper.number,stamp=pending)['code']=='ADMIN_TARGET_CHANGED'
    helper.do('status',403)
    assert helper.client.request('GET','/me')['id']==helper.uid
    # A handover can change the target while a confirmation is still open.
    operate('successor',helper.uid,refs)
    master.do('revoke',409,query=helper.number,stamp=pending)
    master.act('revoke',helper,expected=403)
    assert master.target(helper)['role']=='super'
    operate('revoke',helper.uid,refs)
    stale=officer.target(reader)
    master.act('grant',reader,role='support',days='1')
    officer.do('freeze',403,query=reader.number,stamp=stale['stamp'])
    master.act('revoke',reader)
    reader.do('setup',403,password=reader.password)
    print('C2 single device, idle/recent/absolute deadlines, stale target and handover passed')

    info=officer.target(reader)
    receipt=officer.do('freeze',query=reader.number,stamp=info['stamp'])['receipt']
    officer.do('freeze',409,query=reader.number,stamp=info['stamp'])
    reader.client.request('GET','/me',status=401)
    assert officer.do('lookup',query=receipt)['reader']==reader.number
    assert receipt in failed_login(reader.email,reader.password)['error']
    assert receipt not in failed_login(reader.email,sample_password())['error']
    officer.act('unfreeze',reader)
    officer.act('updateCase',reader,case=receipt,status='mistake')
    assert any(row['receipt']==receipt and row['status']=='mistake' for row in officer.do('cases'))
    reader.login()
    assert reader.client.request('GET',file,raw=True)==content
    officer.act('disable',reader)
    officer.act('enable',reader)
    reader.login()
    officer.act('signout',reader)
    reader.client.request('GET','/me',status=401)
    reader.login()
    backup,old=master.backup,master.secret
    master.bind(recovery=backup)
    master.do('recover',403,password=master.password,backup=backup)
    master.do('enter',403,password=master.password,code=otp(old))
    _,token=operate('recover',master.uid,refs)
    master.do('status',403)
    master.bind(token)
    stamp=master.target(helper)['stamp']
    revoke=master.target(officer)['stamp']
    sql("CREATE TRIGGER test_audit_failure BEFORE INSERT ON admin_audit FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic failure'")
    try:
        assert master.do('grant',503,query=helper.number,stamp=stamp,role='support',days='1')['code']=='ADMIN_UNAVAILABLE'
        assert not sql(f"SELECT 1 FROM admin_seats WHERE user_id='{helper.uid}'")
        master.do('revoke',query=officer.number,stamp=revoke)
    finally:
        sql('DROP TRIGGER test_audit_failure')
    officer.do('status',403)
    assert officer.client.request('GET','/me')['id']==officer.uid
    print('C3 freeze, mistake, signout, recovery replay, offline recovery and audit outage passed')

    email=uuid4().hex+'@example.invalid'
    master.do('invite',address=email,stamp=master.do('invitation',address=email)['stamp'])
    token=receive(email,'invite')
    master.do('policy',feature='registration',stamp=master.do('overview')['stamp'])
    try:
        reader.client.request('POST','/auth/invite',dict(token=token),status=403)
    finally:
        master.do('policy',feature='registration',stamp=master.do('overview')['stamp'])
    master.do('withdraw',address=email,stamp=master.do('invitation',address=email)['stamp'])
    reader.client.request('POST','/auth/invite',dict(token=token),status=400)
    upload_id=str(uuid4())
    reader.client.opener.addheaders=[('Idempotency-Key',upload_id)]
    reader.client.upload('once.md',content)
    reader.client.upload('once.md',content,status=409)
    assert len(reader.client.request("GET","/documents"))==2
    master.act('quota',reader,days='31',storage='1',daily='1',expected=400)
    master.act('quota',reader,days='2',storage='1',daily='1')
    other=Client()
    other.login(reader.email,reader.password)
    retry_id=str(uuid4())
    reader.client.opener.addheaders=[('Idempotency-Key',retry_id)]
    def upload(client):
        return client.upload('large.md',b'# '+b'a'*560000,status=(201,409))
    def ask(client):
        return client.request('POST','/documents/'+doc+'/reader/ask',dict(question='control',parse_id=snap['parse_id']),status=(200,429))
    with ThreadPoolExecutor(2) as pool:
        for call in [upload,ask]:
            results=list(pool.map(call,[reader.client,other]))
            assert sum('error' in result for result in results)==1
    # Replay the completed request with its original key.
    retry_id=sql(f"SELECT request_id FROM ai_requests WHERE user_id='{reader.uid}' AND finished")
    reader.client.opener.addheaders=[('Idempotency-Key',retry_id)]
    # Duplicate ids have priority over exhaustion. Distinct requests must hit the quota.
    reader.client.request("POST","/documents/"+doc+"/reader/ask",dict(question="control",parse_id=snap['parse_id']),status=409)
    assert reader.client.request('GET',file,raw=True)==content
    assert reader.client.request('GET','/me/security')['usage']['used']==1
    assert int(sql(f"SELECT COUNT(*) FROM ai_requests WHERE user_id='{reader.uid}' AND finished"))==1
    master.do('policy',feature='parsing',stamp=master.do('overview')['stamp'])
    try:
        job=str(snap['version_id'])
        sql(f"UPDATE parse_jobs SET state='failed',error='synthetic-private' WHERE version_id={int(job)}")
        row=master.do('task',job=job)
        assert row['error']=='PARSE_FAILED' and 'synthetic-private' not in json.dumps(row)
        master.do('retry',403,job=job,stamp=row['stamp'])
    finally:
        master.do('policy',feature='parsing',stamp=master.do('overview')['stamp'])
    master.do('retry',job=job,stamp=row['stamp'])
    master.do('retry',409,job=job,stamp=row['stamp'])
    master.do('leave')
    master.do('overview',403)
    print('C4 registration pause, invite withdrawal, concurrent storage/AI quota, download and parse retry passed')


if __name__=='__main__':
    configure()
    directory()
    port=re.fullmatch(r'http://127\.0\.0\.1:(\d+)',os.environ['READER_AGENT_URL'])
    assert port and re.fullmatch(r'http://127\.0\.0\.1:\d+',os.environ['READER_TEST_PARSER'])
    with ThreadingHTTPServer(('127.0.0.1',int(port[1])),Agent) as server:
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            run(server)
        finally:
            server.shutdown()
