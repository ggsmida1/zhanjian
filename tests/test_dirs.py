import json,subprocess,sys,unittest,tempfile
from pathlib import Path

class Directory(unittest.TestCase):
 def test_persistent(self):
  with tempfile.TemporaryDirectory() as root:
   path=Path(root)/'中文 目录';path.mkdir()
   data=b''.join((json.dumps(dict(op='ls',root=root,path=p))+'\n').encode() for p in ['','missing','中文 目录'])
   proc=subprocess.run([sys.executable,'-I','src/host.py','stream'],input=data,capture_output=True,timeout=6)
   rows=[json.loads(line[3:]) for line in proc.stdout.splitlines()]
   self.assertEqual(len(rows),3)
   self.assertEqual(rows[0]['data']['items'],[['中文 目录',True]])
   self.assertIn('error',rows[1])
   self.assertEqual(rows[2]['data']['items'],[])
