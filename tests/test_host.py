from pathlib import Path
import subprocess as sp, json, sys, os, time, tempfile, unittest, base64
script=Path(__file__).resolve().parents[1]/'src'/'host.py'
class Workbench(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory(prefix='中文 工程')
  self.root=Path(self.tmp.name)
  self.p=self.root/'camera.c'
  self.p.write_bytes('/* 测试 */\r\nint foo;\r\n'.encode())
  self.env={**os.environ,'USERPROFILE':str(self.root),'HOME':str(self.root),'GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':os.devnull}
 def tearDown(self):
  self.tmp.cleanup()
 def call(self,op,path='',**opts):
  q={'root':str(self.root),'op':op,'path':path,**opts}
  res=sp.run([sys.executable,'-I',str(script)],env=self.env,input=json.dumps(q).encode(),capture_output=True,check=True)
  obj=json.loads(res.stdout)
  if 'error' in obj:raise ValueError(obj['error'])
  return obj['data']
 def test_editor(self):
  self.assertIn(['camera.c',False],self.call('ls')['items'])
  a=self.call('read','camera.c')
  text=a['text']+'int x;\r\n'
  self.call('save','camera.c',text=text,hash=a['hash'])
  self.assertEqual(self.p.read_bytes(),text.encode())
  with self.assertRaises(ValueError):self.call('save','camera.c',text='oops',hash=a['hash'])
  self.assertEqual(self.p.read_bytes(),text.encode())
  with self.assertRaises(ValueError):self.call('read','../camera.c')
 def test_search(self):
  (self.root/'out').mkdir();(self.root/'out'/'camera.c').write_text('foo')
  self.assertEqual(self.call('search',term='foo',content=True)['items'][0][:2],['camera.c',2])
  self.assertEqual(len(self.call('search',term='CAMERA')['items']),1)
 def test_git(self):
  def git(*args):sp.run(['git',*args],cwd=self.root,env=self.env,check=True,capture_output=True)
  git('init','-q');git('add','camera.c');git('-c','user.name=Lab','-c','user.email=lab@example.invalid','commit','-qm','test')
  before=self.p.read_bytes()
  self.p.write_bytes(b'int changed;');git('add','camera.c');self.p.write_bytes(before)
  self.assertEqual(self.call('repos')['dirs'],['.'])
  self.assertEqual(self.call('status')[0]['state'],'MM')
  self.assertIn('+int changed;',self.call('diff',name='camera.c',stage=True))
  self.assertIn('-int changed;',self.call('diff',name='camera.c'))
  self.assertTrue(self.call('history'))
 def test_task(self):
  command="Write-Output 'camera.c:2:4: error: testing'; Write-Output ('x'*535000);exit 7" if os.name=='nt' else "echo 'camera.c:2:4: error: testing'; head -c 535000 /dev/zero;exit 7"
  task=self.call('start',command=command)
  data=b''
  for i in range(60):
   d=self.call('poll',id=task,offset=len(data))
   data+=base64.b64decode(d['chunk'])
   if d['code'] is not None and not d['more']:break
   time.sleep(.12)
  self.assertEqual(d['code'],7);self.assertGreater(len(data),535000);self.assertTrue(data.startswith(b'camera.c:2:4'))
 def test_host_bundle_in_sync(self):
  bundler=Path(__file__).resolve().parents[1]/'scripts'/'bundle-host.py'
  res=sp.run([sys.executable,str(bundler),'--check'],capture_output=True,text=True)
  self.assertEqual(res.returncode,0,res.stderr)
if __name__=='__main__':unittest.main()
