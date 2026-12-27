import {spawn,spawnSync} from "node:child_process"; import {mkdirSync,writeFileSync,rmSync,openSync,readFileSync} from "node:fs"; import {join} from "node:path";
const ps=c=>{const r=spawnSync("powershell",["-NoProfile","-Command",c],{encoding:"utf8"});return (r.stdout+r.stderr).trim()};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
mkdirSync("shots",{recursive:true});
const log=openSync("shots/mock.log","w");
const mock=spawn("python",["-u","desktop/mock_pacs.py"],{stdio:["ignore",log,log]});
const data=join(process.env.APPDATA,"io.github.augustanahb.pacsman.rust-preview"); mkdirSync(data,{recursive:true});
const config=mode=>{rmSync(join(data,"pacs.json"),{force:true}); if(mode) writeFileSync(join(data,"pacs.json"),JSON.stringify({local:{ae_title:"RADIANT",listener_port:11112},servers:[{id:"demo",host:"127.0.0.1",port:11113,ae_title:"DEMO_PACS",retrieve:mode,description:"Mock PACS"}],selected:"demo",model:"study",http_port:8080}))};
const open=u=>ps(`Start-Process '${u}'`);
const close=()=>ps("Get-Process pacsman-rust,pacsman-gateway -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep 2");
async function evaluate(target,expression){const w=new WebSocket(target.webSocketDebuggerUrl);await new Promise((r,j)=>{w.onopen=r;w.onerror=j});const p=new Promise(r=>w.onmessage=m=>r(JSON.parse(m.data)));w.send(JSON.stringify({id:1,method:"Runtime.evaluate",params:{expression,awaitPromise:true,returnByValue:true}}));const v=await p;w.close();return v.result?.result?.value}
async function state(){let t;try{t=await(await fetch("http://127.0.0.1:9222/json")).json()}catch{return{}}
 const find=n=>t.find(x=>x.type==="page"&&x.url.includes(n));const s=find("search.html"),v=find("index.html");
 return{msg:s&&await evaluate(s,"document.querySelector('#ris-message')?.textContent"),rows:s&&await evaluate(s,"document.querySelectorAll('#studies tbody tr').length"),searchHidden:s&&await evaluate(s,"document.hidden"),viewerHidden:v&&await evaluate(v,"document.hidden"),study:v&&await evaluate(v,"document.body.innerText.includes('Synthetic CT phantom')"),other:v&&await evaluate(v,"(document.body.innerText.match(/Synthetic duplicate/g)||[]).length"),viewer:v}}
const shot=n=>ps(`Add-Type -A System.Windows.Forms,System.Drawing;$b=[Windows.Forms.Screen]::PrimaryScreen.Bounds;$i=New-Object Drawing.Bitmap $b.Width,$b.Height;[Drawing.Graphics]::FromImage($i).CopyFromScreen(0,0,0,0,$i.Size);$s=New-Object Drawing.Bitmap $i,([int]($i.Width*0.8)),([int]($i.Height*0.8));$s.Save("$pwd/shots/${n}.jpg",[Drawing.Imaging.ImageFormat]::Jpeg)`);
let failed=0;
async function check(name,url,ok){const e=open(url);if(e)console.log(e);const end=Date.now()+25000;let s;do{await sleep(700);s=await state();if(ok(s)){await sleep(1500);s=await state();if(ok(s))break}}while(Date.now()<end);const pass=ok(s);if(!pass)failed++;delete s.viewer;console.log(pass?"PASS":"FAIL",name,JSON.stringify(s));shot(name.replace(/\W+/g,"-"));if(!pass)console.log(ps("Get-Process | Where-Object ProcessName -match 'pacsman|msedgewebview2' | Select-Object ProcessName,Id,MainWindowTitle | Format-Table | Out-String"),readFileSync("shots/mock.log","utf8"));if(!pass||/minimized|duplicate|no server/.test(name))console.log("SHOT "+name.replace(/\W+/g,"-")+" "+readFileSync("shots/"+name.replace(/\W+/g,"-")+".jpg").toString("base64"))}
const L="pacsman-ris://open/",opened=s=>s.study&&s.searchHidden&&!s.viewerHidden,says=t=>s=>s.msg?.includes(t)&&!s.searchHidden;
console.log(ps("(Get-Item 'HKCU:\\Software\\Classes\\pacsman-ris\\shell\\open\\command').GetValue('')"));
close();config("C-GET");await sleep(3000);
await check("closed C-GET one match",L+"SYNTH001",opened);
await check("running no match",L+"NOPE1",says("No study with accession number NOPE1"));
await check("running duplicate",L+"DUP001",s=>says("2 studies")(s)&&s.rows===2);
await check("running invalid",L+"SYNTH001?x=1",says("not valid"));
const v=(await state()).viewer;if(v)await evaluate(v,"window.__TAURI__.window.getCurrentWindow().minimize()");
await check("running minimized one match",L+"SYNTH001",opened);
console.log("instances",ps("(Get-Process pacsman-rust).Count"));
close();await check("closed duplicate",L+"DUP001",s=>says("2 studies")(s)&&s.rows===2&&!s.study);
close();await check("closed no match",L+"NOPE2",s=>says("NOPE2")(s)&&!s.study);
close();await check("closed invalid",L+"a/b",says("not valid"));
close();config("C-MOVE");await check("closed C-MOVE one match",L+"SYNTH001",opened);
close();config();await check("closed no server",L+"SYNTH001",says("No PACS server is configured"));
close();
ps("Start-Process -Wait (Join-Path $env:RUNNER_TEMP 'PACSmanInstallProbe\\uninstall.exe') '/S'; Start-Sleep 5");
const left=ps("Test-Path HKCU:\\Software\\Classes\\pacsman-ris");console.log("key after uninstall:",left);if(left!=="False")failed++;
mock.kill();console.log(readFileSync("shots/mock.log","utf8"));process.exit(failed?1:0);
