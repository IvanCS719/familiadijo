import { firebaseConfig } from "./firebase-config.js";
import { SAMPLE } from "./game-data.js";

/* ================= CONFIG ================= */
const FB="https://www.gstatic.com/firebasejs/11.0.2/";
const REREAD_EACH_TURN=true; // releer la pregunta antes de cada turno
const MAX_DUEL_FAILS=6;      // fallos seguidos en el duelo antes de pasar a revelación manual
/* ================= UTILIDADES ================= */
const $=s=>document.querySelector(s), P=new URLSearchParams(location.search);
const room=P.get("room"), team=P.get("team");
const norm=t=>(t||"").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^a-z0-9ñ ]/g," ").split(/\s+/).filter(Boolean).map(w=>w.length>3?w.replace(/s$/,""):w).join(" ");
const setStatus=(m,c="")=>{document.querySelectorAll("#status").forEach(e=>{e.textContent=m;e.className=c})};
const other=t=>t==="blue"?"red":"blue", NAME={blue:"Azul",red:"Rojo"};
let store,S={},G=null;

/* ================= STORE (Firestore o local) ================= */
async function makeStore(room,cfg){
  if(!cfg){ // modo local: localStorage + evento storage (mismo navegador)
    const k="fam:"+room, ka=k+":att";
    return {mode:"local",uid:"local",
      sub(cb){const f=()=>{const v=localStorage.getItem(k);v&&cb(JSON.parse(v))};addEventListener("storage",e=>e.key===k&&f());f()},
      set(st){localStorage.setItem(k,JSON.stringify(st))},
      send(a){const l=JSON.parse(localStorage.getItem(ka)||"[]");l.push({...a,id:Date.now()+Math.random()});localStorage.setItem(ka,JSON.stringify(l.slice(-30)))},
      subAtt(cb){addEventListener("storage",e=>{if(e.key===ka)JSON.parse(e.newValue||"[]").forEach(cb)})}};
  }
  const {initializeApp}=await import(FB+"firebase-app.js"), fs=await import(FB+"firebase-firestore.js");
  const app=initializeApp(cfg), au=await import(FB+"firebase-auth.js");
  const uid=(await au.signInAnonymously(au.getAuth(app))).user.uid;
  const db=fs.getFirestore(app), ref=fs.doc(db,"rooms",room), col=fs.collection(db,"rooms",room,"attempts");
  const er=e=>setStatus("Error Firestore: "+e.message,"err");
  return {mode:"firebase",uid,
    sub:cb=>fs.onSnapshot(ref,d=>{setStatus("Conectado ✔ (Firestore)","ok");d.exists()&&cb(d.data())},er),
    set:st=>fs.setDoc(ref,st).catch(er),
    send:a=>fs.addDoc(col,{...a,uid}).catch(er),
    subAtt:cb=>fs.onSnapshot(col,q=>q.docChanges().forEach(c=>c.type==="added"&&cb({id:c.doc.id,...c.doc.data()})),er)};
}

/* ================= SONIDO Y VOZ ================= */
let actx,voiceOn=true;
function tone(f,d,type="sine",delay=0,v=.2){try{actx=actx||new AudioContext();const o=actx.createOscillator(),g=actx.createGain();o.type=type;o.frequency.value=f;g.gain.value=v;o.connect(g);g.connect(actx.destination);const t=actx.currentTime+delay;o.start(t);g.gain.exponentialRampToValueAtTime(.001,t+d);o.stop(t+d)}catch(e){}}
const sfx={
  ok:()=>{tone(660,.15,"triangle");tone(880,.25,"triangle",.15)},
  strike:()=>{tone(150,.6,"sawtooth",0,.3)},
  steal:()=>{[500,400,500,400].forEach((f,i)=>tone(f,.15,"square",i*.16,.15))},
  time:()=>{tone(300,.2,"square");tone(220,.4,"square",.2)},
  buzz:()=>{tone(1000,.15,"square");tone(1300,.25,"square",.15)},
  win:()=>{[523,659,784,1047].forEach((f,i)=>tone(f,.3,"triangle",i*.18))}};

/* ================= MÚSICA (solo tablero) ================= */
const MUSIC={lobby:"audio/lobby.mp3",start:"audio/inicio.mp3",play:"audio/juego.mp3",round:"audio/ronda.mp3",win:"audio/ganador.mp3"};
let vol=+(localStorage.getItem("fam:vol")??.5), lastVol=vol||.5, bg=null, bgName="", speaking=0, jing=0;
const applyVol=()=>{if(bg)bg.volume=vol*((speaking||jing)?.3:1)}; // baja la música mientras habla el conductor
const mk=(src,loop)=>{const a=new Audio(src);a.loop=loop;a.volume=vol;return a};
function music(name){ // música de fondo en loop; music("") la detiene
  if(bgName===name)return;bgName=name;
  if(bg){bg.pause();bg=null}
  if(!name)return;
  bg=mk(MUSIC[name],true);applyVol();bg.play().catch(()=>{});
}
function jingle(name){ // sonido de una sola vez; devuelve promesa que termina cuando acaba
  return new Promise(res=>{
    const a=mk(MUSIC[name],false);let d=false;jing++;applyVol();
    const end=()=>{if(d)return;d=true;jing--;applyVol();res()};
    a.onended=end;a.onerror=end;a.play().catch(end);setTimeout(end,10000);
  });
}
function setVol(v){vol=v;localStorage.setItem("fam:vol",v);applyVol()}
function syncVol(){document.querySelectorAll(".volctl").forEach(r=>r.value=vol);document.querySelectorAll(".volmute").forEach(b=>b.textContent=vol?"🔊":"🔇")}

function speak(t){return new Promise(res=>{
  if(!voiceOn||!window.speechSynthesis)return res();
  speechSynthesis.cancel();const u=new SpeechSynthesisUtterance(t);u.lang="es-MX";
  const v=speechSynthesis.getVoices().find(v=>v.lang.startsWith("es"));if(v)u.voice=v;
  speaking++;applyVol();let done=false;const fin=()=>{if(!done){done=true;speaking--;applyVol();res()}};u.onend=fin;u.onerror=fin;setTimeout(fin,20000);speechSynthesis.speak(u)})}
async function nextTurn(pre,force){
  if(pre)await speak(pre);
  if(REREAD_EACH_TURN||force){commit({phase:"reading"});await speak(S.question)}
  startTurn();
}

/* ================= HOST: LÓGICA ================= */
const seen=new Set(), boot=Date.now();
const pot=()=>G?S.revealed.reduce((s,i)=>s+G.rounds[S.round].answers[i].points,0):0;
function commit(p){Object.assign(S,p);renderHost();store.set(S)}
function newState(){return{hostUid:store.uid,phase:"lobby",round:0,maxRounds:G.maxRounds||G.rounds.length,question:"",n:0,revealed:[],strikes:{blue:0,red:0},scores:{blue:0,red:0},active:"",mode:"play",fails:0,turnStartedAt:0,dur:G.turnDurationSec||12,msg:"",showAll:false}}

// 1) Inicio de ronda: se lee la pregunta y se abre el botón para el duelo
async function startRound(i){
  const R=G.rounds[i];
  commit({round:i,question:R.question,n:R.answers.length,revealed:[],strikes:{blue:0,red:0},mode:"duel",fails:0,active:"",showAll:false,msg:"Ronda "+(i+1)+(R.multiplier>1?" · puntos x"+R.multiplier:"")+" · ¡DUELO!",phase:"reading"});
  await speak(`Ronda ${i+1}. ${R.multiplier>1?"Los puntos valen por "+R.multiplier+". ":""}Pregunta para el duelo. ${R.question}`);
  sfx.buzz();
  commit({phase:"buzz",msg:"🔔 ¡El primero en presionar su botón responde!"});
}
// 2) El primero que presiona gana la oportunidad (los demás botones se bloquean al salir de "buzz")
async function onBuzz(t){
  if(S.phase!=="buzz")return;
  commit({active:t,phase:"intro",msg:"🔔 ¡Equipo "+NAME[t]+" responde!"});
  sfx.buzz();
  await speak("Equipo "+NAME[t]);
  startTurn();
}
// 3) Fallo o tiempo agotado en el duelo: la oportunidad pasa al oponente (y así sucesivamente)
async function duelFail(why){
  const f=S.fails+1,nx=other(S.active);
  if(f>=MAX_DUEL_FAILS){commit({fails:f,phase:"reveal",msg:"Nadie acertó el duelo. "+why});speak("Nadie acertó el duelo");return}
  commit({fails:f,active:nx,phase:"intro",msg:"❌ "+why+" · Oportunidad para "+NAME[nx]});
  await speak("Equipo "+NAME[nx]+", es tu oportunidad. "+S.question);
  startTurn();
}
function startTurn(){music("play");fired=false;commit({phase:"turn",turnStartedAt:Date.now(),dur:G.turnDurationSec||12})}
function match(text){
  const n=norm(text);if(!n)return -1;const R=G.rounds[S.round];
  for(let i=0;i<R.answers.length;i++){
    if(S.revealed.includes(i))continue;
    for(const k of [R.answers[i].text,...(R.answers[i].aliases||[])]){
      const nk=norm(k);if(nk&&(n===nk||(" "+n+" ").includes(" "+nk+" ")))return i;
      if(k.includes(" o ")&&k.split(" o ").some(p=>norm(p)===n))return i;
    }}
  return -1;
}
async function attempt(a){
  if(seen.has(a.id)||a.ts<boot-2000)return;seen.add(a.id);
  if(a.type==="buzz")return onBuzz(a.team);
  if(S.phase!=="turn"||a.team!==S.active)return;
  const i=match(a.text);
  if(i<0)return strike("«"+a.text+"» no está en el tablero");
  const R=G.rounds[S.round],wasDuel=S.mode==="duel";sfx.ok();
  commit({revealed:[...S.revealed,i],msg:`✔ ${R.answers[i].text} (${R.answers[i].points})`,phase:"between",mode:wasDuel?"play":S.mode});
  if(S.mode==="steal"){await speak("¡Robo exitoso!");return endRound(S.active)}
  if(S.revealed.length>=R.answers.length)return endRound(S.active);
  // el que acierta en el duelo se queda con el control: "siguiente jugador" y se relee la pregunta
  if(wasDuel)return setTimeout(()=>nextTurn("¡Correcto! El equipo "+NAME[S.active]+" gana el duelo. Siguiente jugador.",true),900);
  setTimeout(()=>nextTurn("Correcto. Siguiente jugador."),900);
}
let fired=false;
function strike(why){
  if(S.phase!=="turn"||fired)return;fired=true;sfx.strike();
  if(S.mode==="duel")return duelFail(why);
  if(S.mode==="steal"){const owner=other(S.active);commit({phase:"between",msg:"❌ Robo fallido. "+why});(async()=>{await speak("Robo fallido");endRound(owner)})();return}
  const s={...S.strikes};s[S.active]++;
  if(s[S.active]>=3){
    commit({strikes:s,mode:"steal",active:other(S.active),phase:"reading",msg:"¡3 strikes! Robo para "+NAME[other(S.active)]});
    sfx.steal();speak("Tres strikes. Turno de robo para el equipo "+NAME[S.active]+".").then(async()=>{await speak("La pregunta es: "+S.question);startTurn()});
  }else{
    commit({strikes:s,msg:"❌ "+why,phase:"between"});
    nextTurn(s[S.active]===2
      ? `Segundo strike. El equipo ${NAME[other(S.active)]} debe ir buscando una respuesta para robar los puntos. Siguiente jugador.`
      : "Strike. Siguiente jugador.");
  }
}
async function endRound(w){
  const m=G.rounds[S.round].multiplier||1,gain=pot()*m,sc={...S.scores};
  if(w)sc[w]+=gain;
  music("");
  commit({scores:sc,showAll:true,phase:"between",msg:w?`🏆 ${NAME[w]} gana ${gain} puntos · Azul ${sc.blue} – Rojo ${sc.red}`:"Ronda cerrada sin puntos"});
  if(w)jingle("round");
  await speak(w?`El equipo ${NAME[w]} gana la ronda y se lleva ${gain} puntos. Ahora tiene ${sc[w]} puntos. El equipo ${NAME[other(w)]} tiene ${sc[other(w)]}.`:"Ronda cerrada sin puntos.");
  commit({phase:"roundEnd"});
}
async function nextStep(){
  if(S.phase==="lobby"){
    commit({phase:"reading",mode:"duel",question:"",msg:"🎬 ¡Comienza la partida!"});
    music("");await jingle("start");
    return startRound(0);
  }
  if(S.phase==="roundEnd"){
    if(S.round+1<S.maxRounds)return startRound(S.round+1);
    const{blue:b,red:r}=S.scores,w=b===r?null:b>r?"blue":"red";
    music("");
    commit({phase:"final",msg:w?`🏆 ¡Gana el equipo ${NAME[w]}! ${b} a ${r}`:`🤝 ¡Empate! ${b} a ${r}`});
    await speak(S.msg.replace(/🏆|🤝/,""));
    music("win");
  }
}
setInterval(()=>{ // temporizador del host
  if(G&&S.phase==="turn"&&Date.now()-S.turnStartedAt>=S.dur*1000&&!fired){sfx.time();strike("Se acabó el tiempo")}
},250);

/* ================= HOST: UI ================= */
function renderHost(){
  if(!G||!S.phase)return;
  const R=G.rounds[S.round]||G.rounds[0],act=["turn","between","reading","intro"].includes(S.phase);
  $("#sb").textContent=S.scores.blue;$("#sr").textContent=S.scores.red;
  $("#xb").textContent="✖".repeat(S.strikes.blue);$("#xr").textContent="✖".repeat(S.strikes.red);
  $("#tb").classList.toggle("on",act&&S.active==="blue");
  $("#tr").classList.toggle("on",act&&S.active==="red");
  $("#rn").textContent=S.phase==="lobby"?0:S.round+1;$("#rm").textContent=S.maxRounds;
  $("#pot").textContent=pot()*(R.multiplier||1);
  $("#mode").textContent=S.mode==="duel"&&S.phase!=="lobby"?"⚔ DUELO":S.mode==="steal"&&["turn","reading","intro"].includes(S.phase)?"🥷 ROBO":"";
  $("#q").textContent=S.phase==="lobby"?"Presiona “Iniciar”":S.question;
  $("#msg").textContent=S.msg||"";
  $("#board").innerHTML=S.phase==="lobby"?"":R.answers.slice(0,S.n||R.answers.length).map((a,i)=>{
    const open=S.revealed.includes(i),sa=!open&&S.showAll;
    return`<div class="tile ${open?"open":sa?"dim":""}" data-i="${i}"><span class="n">${i+1}</span>${open||sa?`<b>${a.text}</b><i>${a.points}</i>`:""}</div>`}).join("");
  $("#next").classList.toggle("hide",!["lobby","roundEnd"].includes(S.phase));
  $("#next").textContent=S.phase==="lobby"?"▶ Iniciar":(S.round+1<S.maxRounds?"▶ Siguiente ronda":"🏁 Resultado final");
  ["b","r","n"].forEach(k=>$("#award-"+k).classList.toggle("hide",S.phase!=="reveal"));
  ["b","r"].forEach(k=>$("#duel-"+k).classList.toggle("hide",S.phase!=="buzz"));
}
setInterval(()=>{ // reloj del host
  const c=$("#clock");if(!c)return;
  const left=S.phase==="turn"?Math.max(0,Math.ceil(S.dur-(Date.now()-S.turnStartedAt)/1000)):null;
  c.textContent=left===null?(["reading","intro"].includes(S.phase)?"🎤":S.phase==="buzz"?"🔔":"--"):left;c.classList.toggle("low",left!==null&&left<=3);
},200);

function urlFor(t,cfgStr){
  const base=location.href.split("?")[0].split("#")[0];
  return`${base}?room=${encodeURIComponent($("#roomId").value.trim())}&team=${t}`+(cfgStr?"&cfg="+encodeURIComponent(btoa(unescape(encodeURIComponent(cfgStr)))):"");
}
async function initHost(){
  $("#host").classList.remove("hide");
  $("#snd").classList.remove("hide"); // lo primero: permiso de sonido y voz
  $("#roomId").value=localStorage.getItem("fam:room")||"familia"+Math.floor(Math.random()*900+100);
  $("#cfg").value=localStorage.getItem("fam:cfg")||(firebaseConfig?JSON.stringify(firebaseConfig):"");
  $("#json").value=JSON.stringify(SAMPLE,null,1);
  let cfgStr="";
  document.querySelectorAll(".volctl").forEach(r=>r.oninput=()=>{setVol(+r.value);if(vol)lastVol=vol;syncVol()});
  document.querySelectorAll(".volmute").forEach(b=>b.onclick=()=>{setVol(vol?0:lastVol);syncVol()});
  syncVol();
  $("#connect").onclick=async()=>{
    try{
      G=JSON.parse($("#json").value);if(!G.rounds?.length)throw Error("El JSON no tiene rondas");
      cfgStr=$("#cfg").value.trim();const cfg=cfgStr?JSON.parse(cfgStr):null;
      const room=$("#roomId").value.trim();if(!room)throw Error("Falta el ID de sala");
      localStorage.setItem("fam:room",room);localStorage.setItem("fam:cfg",cfgStr);
      store=await makeStore(room,cfg);
      S=newState();store.set(S);store.subAtt(attempt);
      $("#setup").classList.add("hide");$("#game").classList.remove("hide");renderHost();
      $("#urlb").value=urlFor("blue",cfgStr);$("#urlr").value=urlFor("red",cfgStr);
      speechSynthesis?.getVoices();
    }catch(e){setStatus("Error: "+e.message,"err")}
  };
  $("#sndbtn").onclick=()=>{
    actx=actx||new AudioContext();actx.resume();tone(880,.2,"triangle");
    if(window.speechSynthesis){speechSynthesis.cancel();const u=new SpeechSynthesisUtterance("Sonido activado");u.lang="es-MX";speechSynthesis.speak(u)}
    music("lobby");
    $("#snd").classList.add("hide");
  };
  $("#board").onclick=e=>{const t=e.target.closest(".tile");if(!t||S.phase==="lobby")return;const i=+t.dataset.i,r=S.revealed;
    commit({revealed:r.includes(i)?r.filter(x=>x!==i):[...r,i]})};
  $("#next").onclick=nextStep;
  $("#showall").onclick=()=>S.phase!=="lobby"&&commit({showAll:!S.showAll});
  $("#award-b").onclick=()=>endRound("blue");$("#award-r").onclick=()=>endRound("red");$("#award-n").onclick=()=>endRound(null);
  $("#duel-b").onclick=()=>onBuzz("blue");$("#duel-r").onclick=()=>onBuzz("red");
  for(const t of["b","r"]){const T=t==="b"?"blue":"red";
    $("#s"+t+"+").onclick=()=>commit({strikes:{...S.strikes,[T]:Math.min(3,S.strikes[T]+1)}});
    $("#s"+t+"-").onclick=()=>commit({strikes:{...S.strikes,[T]:Math.max(0,S.strikes[T]-1)}});
    $("#cp"+t).onclick=()=>navigator.clipboard.writeText(urlFor(T,cfgStr)).then(()=>{$("#status2").textContent="URL "+NAME[T]+" copiada ✔"});
    $("#op"+t).onclick=()=>window.open(urlFor(T,cfgStr),"_blank");}
  $("#voice").onclick=e=>{voiceOn=!voiceOn;e.target.textContent="🔊 Voz: "+(voiceOn?"ON":"OFF");if(!voiceOn)speechSynthesis?.cancel()};
  $("#reset").onclick=()=>confirm("¿Reiniciar la partida?")&&(music("lobby"),S=newState(),commit({}));
}

/* ================= CELULAR ================= */
let pressed=false;
async function initPhone(){
  const T=team==="red"?"red":"blue";
  document.body.classList.add("phone",T);$("#phone").classList.remove("hide");
  $("#pt").textContent=T==="blue"?"🔵 Equipo Azul":"🔴 Equipo Rojo";
  $("#micperm").classList.remove("hide");
  $("#micbtn").onclick=async()=>{
    try{const m=await navigator.mediaDevices.getUserMedia({audio:true});m.getTracks().forEach(t=>t.stop());$("#micperm").classList.add("hide")}
    catch(e){$("#micmsg").textContent="No se pudo activar el micrófono ("+(e.name||"error")+"). Revisa el permiso del sitio en tu navegador o responde escribiendo.";$("#micskip").classList.remove("hide")}
  };
  $("#micskip").onclick=()=>$("#micperm").classList.add("hide");
  let cfg=null;const c=P.get("cfg");
  try{if(c)cfg=JSON.parse(decodeURIComponent(escape(atob(c))))}catch(e){setStatus("Config inválida","err")}
  try{store=await makeStore(room,cfg)}catch(e){return $("#ps").textContent="Error: "+e.message}
  store.sub(s=>{S=s;renderPhone(T)});
  setInterval(()=>renderPhone(T),250);
  const send=txt=>{txt=(txt||"").trim();if(!txt)return;
    if(S.phase!=="turn"||S.active!==T){$("#pm").textContent="Aún no es tu turno";return}
    store.send({team:T,text:txt,ts:Date.now()});$("#pm").textContent="Enviado: "+txt;$("#txt").value=""};
  $("#buzz").onclick=()=>{
    if(S.phase!=="buzz"||pressed)return;
    pressed=true;$("#buzz").disabled=true;
    store.send({type:"buzz",team:T,text:"buzz",ts:Date.now()});$("#pm").textContent="¡Botón enviado!"};
  $("#send").onclick=()=>send($("#txt").value);
  $("#txt").onkeydown=e=>e.key==="Enter"&&send($("#txt").value);
  const SR=window.SpeechRecognition||window.webkitSpeechRecognition;
  $("#mic").onclick=()=>{
    if(!SR)return $("#pm").textContent="Sin reconocimiento de voz: escribe tu respuesta";
    const r=new SR();r.lang="es-MX";r.maxAlternatives=3;$("#mic").textContent="👂 Escuchando…";
    r.onresult=e=>{const t=e.results[0][0].transcript;$("#pm").textContent="Dijiste: "+t;send(t)};
    r.onerror=e=>$("#pm").textContent="Mic: "+e.error;
    r.onend=()=>$("#mic").textContent="🎙 Hablar";r.start()};
}
function renderPhone(T){
  if(!S.phase)return;const st=$("#ps");
  $("#pq").textContent=S.question||"";
  if(S.phase!=="buzz")pressed=false;
  $("#buzz").disabled=S.phase!=="buzz"||pressed;
  const mine=S.active===T,live=S.phase==="turn";
  if(S.phase==="lobby"){st.textContent="Esperando inicio…";st.className="state"}
  else if(["final","roundEnd","reveal"].includes(S.phase)){st.textContent=S.msg||"Fin de ronda";st.className="state"}
  else if(S.phase==="buzz"){st.textContent=pressed?"✋ Botón enviado…":"🔔 ¡Presiona tu botón!";st.className="state go"}
  else if(S.mode==="duel"&&S.phase==="reading"){st.textContent="🎤 Escucha la pregunta…";st.className="state"}
  else if(mine){st.textContent=S.mode==="steal"?"🥷 ¡ROBA PUNTOS!":"🎯 ¡Es tu turno!";st.className="state "+(S.mode==="steal"?"steal":"go")}
  else{st.textContent="⏳ Turno del equipo "+NAME[S.active];st.className="state"}
  $("#pc").textContent=live?Math.max(0,Math.ceil(S.dur-(Date.now()-S.turnStartedAt)/1000)):"--";
  if(S.msg&&["turn","between","intro"].includes(S.phase))$("#pm").textContent=S.msg;
}

/* ================= ARRANQUE ================= */
room&&team?initPhone():initHost();