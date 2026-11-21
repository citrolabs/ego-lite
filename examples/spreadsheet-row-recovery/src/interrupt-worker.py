from pathlib import Path
import subprocess,time,json,urllib.request,os,signal,datetime
p=Path(__file__).parent;barrier=p/'kill-barrier.json';assert not barrier.exists();proc=subprocess.Popen(['/usr/bin/python3',str((p/'batch-worker.py').resolve())]);deadline=time.monotonic()+50
while not barrier.exists():
 if proc.poll()is not None:raise RuntimeError('Worker exited before barrier '+str(proc.returncode))
 if time.monotonic()>deadline:proc.terminate();raise RuntimeError('Barrier deadline exceeded')
 time.sleep(.2)
web=json.load(urllib.request.urlopen('http://127.0.0.1:8814/api/admin/state'));assert web['records']['V1']['status']=='Ready';assert sum(e['type']=='accepted_write'and e['id']=='V1'for e in web['events'])==1;intent=json.loads((p/'row-journal.json').read_text());assert intent['rows'][0]['verdict']=='in_flight';os.kill(proc.pid,signal.SIGKILL);code=proc.wait(timeout=5);assert code==-9;d={'at':datetime.datetime.now(datetime.timezone.utc).isoformat(),'pid':proc.pid,'command':['/usr/bin/python3',str((p/'batch-worker.py').resolve())],'signal':'SIGKILL','return_code':code,'barrier':json.loads(barrier.read_text()),'website_record':web['records']['V1'],'journal_verdict':'in_flight','browser_action_completed_before_process_kill':True,'server_restarted':False,'limitation':'Runner interruption after browser action returned, not a network-timeout or server-crash experiment.'};(p/'interruption-proof.json').write_text(json.dumps(d,indent=2));print(json.dumps(d),flush=True)
