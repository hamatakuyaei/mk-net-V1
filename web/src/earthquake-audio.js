import {issuedAt, eventText} from './p2p.js';
import {p2pScale} from './earthquake.js';

export function announcement(e) {
  if(e.code===551) {
    const drill=e.test||e.issue?.type==='練習';
    return `${drill?'訓練です。':''}地震情報。${e.earthquake?.hypocenter?.name||'震源不明'}。最大震度${p2pScale(e.earthquake?.maxScale)}。`;
  }
  const view=eventText(e);
  return `${view.title}。${view.lines.filter(line=>!line.startsWith('発表')).join('。')}。`.slice(0,500);
}

// The initial history is silent. Only unseen, recently issued bulletins are read.
export function shouldAnnounce(e, {history=false, initialized=false, now=Date.now()}={}) {
  const age=now-issuedAt(e);
  return (!history||initialized)&&age>=-10000&&age<180000;
}

export function setupEarthquakeAudio(button,status,host=window) {
  if(!host.speechSynthesis||!host.SpeechSynthesisUtterance) {
    button.disabled=true;status.textContent='このブラウザーは音声読み上げに対応していません。';return ()=>{};
  }
  let enabled=false,pending=0,generation=0;
  const speak=(text,urgent=false)=>{
    if(urgent){host.speechSynthesis.cancel();pending=0;generation++;}
    if(pending>=3)return;
    const turn=generation,utterance=new host.SpeechSynthesisUtterance(text);
    utterance.lang='ja-JP';utterance.rate=1;pending++;
    utterance.onend=()=>{if(turn===generation)pending=Math.max(0,pending-1);};
    utterance.onerror=()=>{if(turn===generation){pending=Math.max(0,pending-1);status.textContent='音声を再生できませんでした。端末の音声設定を確認してください。';}};
    host.speechSynthesis.speak(utterance);
  };
  button.onclick=()=>{
    enabled=!enabled;button.setAttribute('aria-pressed',String(enabled));
    button.textContent=enabled?'音声を無効にする':'音声を有効にする';
    status.textContent=enabled?'新しく受信した地震・津波情報を読み上げます。':'音声は無効です。有効にすると確認音声が流れます。';
    host.speechSynthesis.cancel();generation++;pending=0;
    if(enabled)speak('地震情報の音声読み上げを有効にしました。');
  };
  return e=>{if(enabled)speak(announcement(e),e.code===556);};
}
