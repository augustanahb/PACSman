import {spawn,spawnSync} from "node:child_process"; import {mkdirSync,writeFileSync,readFileSync,openSync,existsSync,readdirSync} from "node:fs"; import {join,resolve} from "node:path"; import {generateKeyPairSync,createHash} from "node:crypto";
const ps=c=>{const r=spawnSync("powershell",["-NoProfile","-Command",c],{encoding:"utf8"});return (r.stdout+r.stderr).trim()}; const sleep=ms=>new Promise(r=>setTimeout(r,ms));
mkdirSync("shots",{recursive:true}); let failed=0;
const shot=n=>{ps(`Add-Type -A System.Windows.Forms,System.Drawing;$b=[Windows.Forms.Screen]::PrimaryScreen.Bounds;$i=New-Object Drawing.Bitmap $b.Width,$b.Height;[Drawing.Graphics]::FromImage($i).CopyFromScreen(0,0,0,0,$i.Size);$i.Save("$pwd/shots/${n}.jpg",[Drawing.Imaging.ImageFormat]::Jpeg)`);try{console.log("SHOT "+n+" "+readFileSync(`shots/${n}.jpg`).toString("base64"))}catch{}};
const check=(name,ok,detail="")=>{if(!ok)failed++;console.log(ok?"PASS":"FAIL",name,typeof detail==="string"?detail:JSON.stringify(detail))};
const setup=resolve("setup",readdirSync("setup").find(f=>f.endsWith("-setup.exe")));
const folder=join(process.env.LOCALAPPDATA,"PACSman"),host=join(folder,"pacsman-native-host.exe"),NAME="io.github.augustanahb.pacsman",manifest=join(folder,NAME+".json");
const KEY=`HKCU:\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NAME}`; const reg=(k=KEY)=>ps(`if(Test-Path '${k}'){(Get-Item '${k}').GetValue('')}`);
const saved=()=>reg("HKCU:\\Software\\PACSman\\BraveExtension");
const ext=name=>{const{publicKey}=generateKeyPairSync("rsa",{modulusLength:2048});const der=publicKey.export({type:"spki",format:"der"});const id=[...createHash("sha256").update(der).digest("hex").slice(0,32)].map(c=>String.fromCharCode(97+parseInt(c,16))).join("");const d=resolve("ext-"+name);mkdirSync(d);writeFileSync(join(d,"manifest.json"),JSON.stringify({manifest_version:3,name,version:"1",key:der.toString("base64"),permissions:["nativeMessaging"],background:{service_worker:"sw.js"}}));writeFileSync(join(d,"sw.js"),"");writeFileSync(join(d,"page.html"),"<!doctype html><title>"+name+"</title>");return{id,d}};

const run=(...a)=>spawnSync(setup,a,{encoding:"utf8"}).status;
// interactive setup
const keys=k=>ps(`Add-Type -A System.Windows.Forms;$s=New-Object -ComObject WScript.Shell;$null=$s.AppActivate('PACSman Setup');Start-Sleep -Milliseconds 400;[Windows.Forms.SendKeys]::SendWait('${k}')`);
const launch=()=>spawn(setup,[],{stdio:"ignore"});
const id="abcdefghijklmnopabcdefghijklmnop";
launch();await sleep(4000);keys("{ENTER}");await sleep(1500);keys("{ENTER}");for(let i=0;i<60&&!existsSync(join(folder,"uninstall.exe"));i++)await sleep(1000);await sleep(6000);shot("1-after-install");
keys("{ENTER}");await sleep(1200);keys("+{TAB}wrong");await sleep(500);shot("2-typed");keys("{ENTER}");await sleep(1500);shot("3-rejected");check("setup page rejects a wrong ID",!reg());
keys("{ENTER}");await sleep(1000);shot("3b-back");keys("{TAB}{TAB}{HOME}+{END}"+id);await sleep(500);shot("3c-typed");await sleep(500);keys("{ENTER}");await sleep(2500);shot("4-finish");
check("setup page registers",reg().toLowerCase()===manifest.toLowerCase()&&saved()===id,reg());console.log(existsSync(manifest)?readFileSync(manifest,"utf8"):"no manifest");
process.exit(failed?1:0);
