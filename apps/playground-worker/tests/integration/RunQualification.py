import pathlib,subprocess,datetime,json,os,secrets,time,tempfile
from OwnedProcesses import ResourceCleanupError, run
root=pathlib.Path(__file__).resolve().parents[4]; out=root/'.toolchain/qualification/backend/runtime'; out.mkdir(parents=True,exist_ok=True); base=out
now=lambda:datetime.datetime.now(datetime.timezone.utc).isoformat()
r={'issue':'UPVE-2533','start':now(),'commands':[],'hosted':'NotTested'};cid=None;private=out/'generated-config.json';password=secrets.token_hex(32)
def call(args,env=None,timeout=60):
    # Avoid pipe backpressure while the subreaper waits for detached children.
    receipt = {}
    with tempfile.TemporaryFile(mode='w+', dir=out) as stdout, tempfile.TemporaryFile(mode='w+', dir=out) as stderr:
        try:
            code = run(args, cwd=root, env=env, stdout=stdout, stderr=stderr, timeout=timeout, receipt=receipt)
        except ResourceCleanupError as error:
            if error.__cause__:
                r['operation_failure_class'] = type(error.__cause__).__name__
            raise
        finally:
            r.setdefault('process_cleanup', []).append({
                'owned_pids': [row['pid'] for row in receipt.get('ownedProcesses', [])],
                'absent_verified': receipt.get('absentVerified', False),
                'errors': receipt.get('errors', [])
            })
        stdout.seek(0)
        stderr.seek(0)
        return subprocess.CompletedProcess(args, code, stdout.read(), stderr.read())
def gate(name,args,env):
 start=now();p=call(args,env,360);text=p.stdout+p.stderr
 assert password not in text,'secret appeared in runtime output'
 (base/(name+'.log')).write_text(text);r['commands'].append({'name':name,'args':args,'start':start,'end':now(),'exit':p.returncode});print(name,p.returncode,flush=True)
 return p.returncode
try:
 env=os.environ.copy();env.update(POSTGRES_USER='task_worker',POSTGRES_DB='task_worker',POSTGRES_PASSWORD=password)
 image='postgres:16.15-alpine@sha256:721873c34ceb9f8d8fc265984940dc982404c105f19ad51be9fdc5970a6080ea'
 p=call(['docker','create','--name','upve-2533-'+secrets.token_hex(5),'--label','project=52ccc13e-4995-4a3f-be37-6f4cf6bebe3e','--label','issue=UPVE-2533','--label','expires='+str(datetime.datetime.now(datetime.timezone.utc)+datetime.timedelta(minutes=12)),'--publish','127.0.0.1::5432','--tmpfs','/var/lib/postgresql/data:rw','-e','POSTGRES_USER','-e','POSTGRES_DB','-e','POSTGRES_PASSWORD',image,'postgres','-c','shared_preload_libraries=pg_stat_statements'],env)
 assert p.returncode==0,'owned resource creation failed';cid=p.stdout.strip();r['container_id']=cid;r['image']=image
 assert call(['docker','start',cid]).returncode==0
 for i in range(40):
  if call(['docker','exec',cid,'pg_isready','-U','task_worker','-d','task_worker']).returncode==0:break
  time.sleep(.25)
 else:raise RuntimeError('readiness timeout')
 ports=json.loads(call(['docker','inspect','--format','{{json .NetworkSettings.Ports}}',cid]).stdout)
 cfg={'host':'127.0.0.1','port':int(ports['5432/tcp'][0]['HostPort']),'user':'task_worker','database':'task_worker','password':password,'schema':'worker_task','encryptionKey':secrets.token_hex(32),'fingerprintKey':secrets.token_hex(32),'cursorKey':secrets.token_hex(32)}
 with private.open('x') as f:os.chmod(private,0o600);json.dump(cfg,f)
 testenv=os.environ.copy();testenv.update(PLAYGROUND_PRIVATE_CONFIG=str(private),D6_RESOURCE_DIRECTORY=str(out),PLAYGROUND_EVIDENCE_DIRECTORY=str(out))
 if not os.environ.get('QUALIFICATION_BROWSER_ONLY'):
  gate('real-pg',['node',str(out/'RepairPg.mjs')],testenv)
  gate('live-qualification',['node','apps/playground-worker/tests/integration/LiveQualification.mjs'],testenv)
 cfg['schema']='worker_demo_task'
 private.write_text(json.dumps(cfg))
 gate('real-browser',['node','apps/playground-worker/tests/integration/RepairCombined.mjs'],testenv)
 r['status']='PASS' if all(c['exit']==0 for c in r['commands']) else 'FAIL'
except BaseException as e:r['status']='FAIL';r['failure_class']=type(e).__name__
finally:
 cleanup_errors=[]
 if cid:
  try:
   p=call(['docker','rm','--force',cid]);r['cleanup_exit']=p.returncode
   if p.returncode!=0:cleanup_errors.append('container-removal-failed')
  except BaseException as e:cleanup_errors.append('container-removal-'+type(e).__name__)
  try:
   p=call(['docker','inspect','--format','{{.Id}}',cid]);r['absent_verified']=p.returncode!=0 and 'no such object' in p.stderr.lower()
   if not r['absent_verified']:cleanup_errors.append('container-absence-unverified')
  except BaseException as e:
   r['absent_verified']=False;cleanup_errors.append('container-inspect-'+type(e).__name__)
 try:
  private.unlink(missing_ok=True);r['private_config_removed']=not private.exists()
  if not r['private_config_removed']:cleanup_errors.append('private-config-remains')
 except BaseException as e:
  r['private_config_removed']=False;cleanup_errors.append('private-config-'+type(e).__name__)
 r['cleanup_errors']=cleanup_errors
 if cleanup_errors or any(not c['absent_verified'] for c in r.get('process_cleanup',[])):r['status']='FAIL'
 r['end']=now();(base/'runtime-resource.json').write_text(json.dumps(r,indent=2));print(json.dumps(r))
raise SystemExit(0 if r['status']=='PASS' else 1)
