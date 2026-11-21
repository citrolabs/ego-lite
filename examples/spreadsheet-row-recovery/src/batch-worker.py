from pathlib import Path
import subprocess,time,os,json
p=Path(__file__).parent
r=subprocess.run(['ego-browser','nodejs'],stdin=(p/'first-row.mjs').open(),stdout=(p/'first-row.log').open('w'),stderr=subprocess.STDOUT)
if r.returncode:raise SystemExit(r.returncode)
(p/'kill-barrier.json').write_text(json.dumps({'pid':os.getpid(),'browser_command_exit':r.returncode,'stage':'after returned browser submit; before durable row verdict'}))
while True:time.sleep(1)
