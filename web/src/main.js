import './navigation.js';
import L from 'leaflet';
import {apiUrl,websocketUrl} from './endpoints.js';
import {MSG_SAMPLE,CausalClockAnchor,ClientIntensityTracker,buildMetadataMap,decodeMknetBinaryFrames,normalizeV2Stations,normalizeV2Waveform} from './v2-client.js';
import './style.css';
import { p2pScale, locatePoints, validCoordinate } from './earthquake.js';
import {rememberEvent,eventKey,activeWarnings,eventText,historyUrl} from './p2p.js';
import { setupPanels } from './panel-controls.js';
import {setupEarthquakeAudio,shouldAnnounce} from './earthquake-audio.js';
import {swReady} from './pwa.js';
const $=id=>document.getElementById(id);
let metadataSignature='';
const classes=['0','1','2','3','4','5弱','5強','6弱','6強','7'];
const colors=['#b4cddc','#8ac8d1','#69d2b2','#b3db78','#f1d36b','#f4aa61','#ee795c','#e85165','#bd63a5','#9666ce'];
const color=cls=>colors[classes.indexOf(cls)]||'#7a8a97';
const time=t=>new Date(t).toLocaleTimeString('ja-JP',{timeZone:'Asia/Tokyo',hour12:false});
let stations=[],selected=new URL(location.href).searchParams.get('station')||localStorage.getItem('mk-station'),points=[],markers=new Map(),socket,config={},lastWaveAt=0;
let metadataMap=new Map(),drawScheduled=false;
const tracker=new ClientIntensityTracker();
const metadataReady=fetch('/stations-metadata.json').then(r=>r.ok?r.json():null).then(d=>{if(d)metadataMap=buildMetadataMap(d);}).catch(()=>{});
const map=L.map('map',{zoomControl:true}).setView([36.7,137.8],5);
const liveLayer=L.layerGroup().addTo(map),earthquakeLayer=L.layerGroup();
let selectedEvent=null,catalogPromise;
const panels=setupPanels(()=>map.invalidateSize());
function mapPadding(){return panels.padding();}
function fitMap(locations,maxZoom=9){if(locations.length)map.fitBounds(L.latLngBounds(locations),{...mapPadding(),maxZoom,animate:false});}
new ResizeObserver(()=>map.invalidateSize()).observe($('map'));
const resetControl=L.control({position:'topleft'});
resetControl.onAdd=()=>{const container=L.DomUtil.create('div','leaflet-bar map-reset-control');container.append($('reset-map'));L.DomEvent.disableClickPropagation(container);L.DomEvent.disableScrollPropagation(container);return container;};
resetControl.addTo(map);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:18,attribution:'&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'}).addTo(map);
$('reset-map').onclick=()=>map.setView([36.7,137.8],5);
document.querySelector('.mobile-nav a[href="#earthquake-info"]').addEventListener('click',()=>panels.open('earthquake'));
document.querySelector('.mobile-nav a[href="#station-sidebar"]').addEventListener('click',()=>panels.open('station'));
for(let i=0;i<classes.length;i++){const chip=document.createElement('span');chip.className='legend-chip';chip.textContent=classes[i];chip.style.background=colors[i];$('legend-colors').append(chip);}
setInterval(()=>{$('clock').textContent=time(Date.now());renderStatus();renderMarkers();},1000);
function renderStations(incoming){
  stations=incoming;
  for(const [id,marker] of markers)if(!stations.some(s=>s.id===id)){liveLayer.removeLayer(marker);markers.delete(id);}
  const select=$('station-select'),old=select.value;
  select.replaceChildren();
  for(const s of stations){const opt=document.createElement('option');opt.value=s.id;opt.textContent=(s.demo?'[合成波] ':'')+s.name;select.append(opt);}
  if(!stations.length){const opt=document.createElement('option');opt.textContent='観測点が登録されていません';opt.value='';select.append(opt);}
  selected=stations.some(s=>s.id===selected)?selected:stations[0]?.id;
  select.value=selected||'';
  renderMarkers();
  if(old!==select.value){points=[];lastWaveAt=0;liveClock.reset();drawWave();void loadWave();}renderStatus();
}
function renderMarkers(){
  for(const s of stations){
    const live=s.status.online&&Date.now()-(s.status.lastSampleAt||0)<10000;const cls=live?s.status.class:null;
    if(!Number.isFinite(s.latitude)||!Number.isFinite(s.longitude))continue;
    const markerIcon=L.divIcon({className:'station-marker',html:'<span class="station-dot" aria-hidden="true"></span>',iconSize:[28,28],iconAnchor:[14,14]});
    let marker=markers.get(s.id);
    if(!marker){marker=L.marker([s.latitude,s.longitude],{icon:markerIcon,keyboard:true,title:s.name}).addTo(liveLayer);marker.on('click',()=>choose(s.id,true));marker.bindTooltip(document.createElement('span'));markers.set(s.id,marker);}
    marker.setLatLng([s.latitude,s.longitude]);const element=marker.getElement();if(element){element.style.setProperty('--color',color(cls));element.querySelector('.station-dot').textContent=live?(cls??'·'):'';}
    const label=document.createElement('span');label.textContent=`${s.name} · ${live?'参考震度 '+(cls??'集計中'):'未受信・停止中'}`;marker.setTooltipContent(label);marker.getElement()?.setAttribute('aria-label',label.textContent);
  }
  $('station-count').textContent=`${stations.filter(s=>s.status.online&&Date.now()-(s.status.lastSampleAt||0)<10000).length} / ${stations.length} 地点 稼働`;
}
function choose(id,pan=false){selected=id;localStorage.setItem('mk-station',id);$('station-select').value=id;points=[];lastWaveAt=0;liveClock.reset();panels.open('station');$('station-content').scrollTop=0;if(pan){showLive(false);const s=stations.find(s=>s.id===id);if(s&&Number.isFinite(s.latitude)&&Number.isFinite(s.longitude))fitMap([[s.latitude,s.longitude]],9);}void loadWave();renderStatus();if(matchMedia('(max-width: 1099px)').matches)$('station-sidebar').scrollIntoView({block:'start'});}
$('station-select').onchange=e=>choose(e.target.value,true);
function renderMetadata(s){
  const entries=[['地点名',s?.name],['地域・地点',s?.locationLabel],['地盤増幅率',s?.groundAmplification],['増幅率の出典',s?.groundAmplificationSource],['センサー型番',s?.sensor.model],['測定範囲',s?.sensor.rangeG==null?null:'±'+s.sensor.rangeG+' g'],['サンプルレート',s?.sampleRate==null?null:s.sampleRate+' Hz'],['分解能',s?.sensor.resolutionBits==null?null:s.sensor.resolutionBits+' bit'],['ノイズ密度',s?.sensor.noiseDensityUgSqrtHz==null?null:s.sensor.noiseDensityUgSqrtHz+' µg/√Hz'],['加速度精度',s?.sensor.accuracyMg==null?null:s.sensor.accuracyMg+' mg'],['仕様の補足',s?.sensor.specificationNote],['設置・校正状況',s?.installation],['備考',s?.notes]];
  const signature=JSON.stringify(entries);if(signature===metadataSignature)return;metadataSignature=signature;
  $('station-metadata').replaceChildren();if(!s)return;
  for(const [label,value] of entries){const box=document.createElement('div'),dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=label;dd.textContent=value==null||value===''?'未登録':String(value);box.append(dt,dd);$('station-metadata').append(box);}
}
function renderStatus(){
  const s=stations.find(s=>s.id===selected);renderMetadata(s);if(!s){for(const id of ['coordinates','intensity','instrumental','pga','last-update'])$(id).textContent='—';$('station-badge').textContent='公開観測点なし';$('quality').textContent='表示できる公開観測点がありません';return;}
  const computed=tracker.summary(s.id);
  const st=computed?{...s.status,...computed,online:s.status.online||computed.online}:s.status;
  const live=st.online&&Date.now()-(st.lastSampleAt||0)<10000;
  $('coordinates').textContent=Number.isFinite(s.latitude)&&Number.isFinite(s.longitude)?`${s.latitude.toFixed(5)}° N / ${s.longitude.toFixed(5)}° E`:'位置未登録';
  $('intensity').textContent=live?(st.class??'—'):'—';$('intensity-swatch').style.background=color(live?st.class:null);
  $('instrumental').textContent=live&&Number.isFinite(st.intensity)?st.intensity.toFixed(1):'—';
  $('pga').textContent=live&&Number.isFinite(st.pgaGal)?st.pgaGal.toFixed(2):'—';
  $('last-update').textContent=st.lastSampleAt?time(st.lastSampleAt):'未受信';
  $('station-badge').textContent=s.demo?'合成波テスト':live?'受信中 (v2)':'未受信・停止中';
  $('quality').textContent=!live?'観測データを受信していません':st.clipped?'センサーの測定範囲を超えています。参考値を確認してください。':!st.ready?`集計中 ${Math.floor(st.windowSeconds||0)} / 60 秒 · ブラウザー計算中`:'直近60秒の参考値 (MK-Net v2) · センサー校正未確認';
}
function scheduleDraw(){
  if(drawScheduled)return;
  drawScheduled=true;
  requestAnimationFrame(()=>{drawScheduled=false;trimWave();drawWave();});
}
async function loadWave(){
  if(!selected)return;const id=selected;
  const st=stations.find(s=>s.id===id);
  const rate=st?.sampleRate||120;
  try{
    const r=await fetch(apiUrl(`/v1/waveform?station=${encodeURIComponent(id)}&seconds=60`));
    if(!r.ok)return;
    const data=await r.json();if(id!==selected)return;
    const history=normalizeV2Waveform(data,rate);
    tracker.seedFromWaveform(id,history,rate,st?.sensor?.rangeG||2);
    const merged=new Map();
    for(const pt of history)merged.set(pt.seq!=null?`s:${pt.seq}`:`t:${pt.t}`,pt);
    for(const pt of points)merged.set(pt.seq!=null?`s:${pt.seq}`:`t:${pt.t}`,pt);
    points=[...merged.values()].sort((a,b)=>a.t-b.t);
    const tail=points[points.length-1];
    if(tail&&!liveClock.initialized){
      liveClock.seed(tail.t,tail.esp??null,null);
    }
    trimWave();drawWave();renderStatus();
  }catch{/* Live data continues when available. */}
}
function trimWave(){
  const latest=points[points.length-1]?.t||Date.now();
  const cutoff=Math.min(Date.now(),latest)-32000;
  if(points.length>0&&points[0].t<=cutoff){
    let lo=0,hi=points.length;
    while(lo<hi){const mid=(lo+hi)>>1;if(points[mid].t<=cutoff)lo=mid+1;else hi=mid;}
    if(lo>0)points.splice(0,lo);
  }
  if(points.length>7200)points.splice(0,points.length-7200);
}
const liveClock=new CausalClockAnchor();
let lastStationRefresh=0;
function connect(){
  socket=new WebSocket(websocketUrl);
  socket.binaryType='arraybuffer';
  socket.onopen=()=>{$('connection').textContent='ライブ接続 (MK-Net v2)';$('connection-dot').style.background='#197a4b';void loadStations().then(()=>loadWave());};
  socket.onmessage=e=>{
    if(!(e.data instanceof ArrayBuffer))return;
    const frames=decodeMknetBinaryFrames(e.data);
    if(frames.length===0)return;
    const now=Date.now();
    let updatedSelected=false;
    let lastSelectedEsp=null;
    const touchedStations=new Set();
    for(let i=frames.length-1;i>=0;i--){
      const f=frames[i];
      if(f.msgType===MSG_SAMPLE&&f.stationHex===selected){lastSelectedEsp=f.espTsUs>>>0;break;}
    }
    for(let i=0;i<frames.length;i++){
      const frame=frames[i];
      if(frame.msgType!==MSG_SAMPLE)continue;
      const s=stations.find(x=>x.id===frame.stationHex);
      const rate=s?.sampleRate||120;
      const dtMs=1000/rate;
      tracker.pushSample(frame.stationHex,frame.accelGal,now,rate,s?.sensor?.rangeG||2);
      if(s){
        touchedStations.add(s);
      }else if(now-lastStationRefresh>3000){
        lastStationRefresh=now;
        void loadStations();
      }
      if(frame.stationHex===selected){
        const batchRemainMs=lastSelectedEsp!=null?((lastSelectedEsp-(frame.espTsUs>>>0))>>>0)/1000:0;
        const t=liveClock.nextTimestamp(frame.sessionId,frame.espTsUs,now,dtMs,batchRemainMs);
        points.push({seq:frame.seqNo,esp:frame.espTsUs>>>0,t,p:frame.accelGal});
        lastWaveAt=now;
        updatedSelected=true;
      }
    }
    for(const s of touchedStations){
      const summary=tracker.summary(s.id,now);
      if(summary)s.status={...s.status,...summary,online:true};
    }
    if(updatedSelected)scheduleDraw();
  };
  socket.onclose=()=>{$('connection').textContent='切断 · 再接続中';$('connection-dot').style.background='#666666';renderStatus();setTimeout(connect,3000);};
  socket.onerror=()=>socket.close();
}
async function loadStations(){
  await metadataReady;
  try{
    const r=await fetch(apiUrl('/v1/stations'));
    if(!r.ok)throw Error();
    const snapshots=await r.json();
    renderStations(normalizeV2Stations(snapshots,metadataMap,tracker));
  }catch{
    $('connection').textContent='観測サーバー停止中';
    if($('station-select').options[0])$('station-select').options[0].textContent='サーバーに接続できません';
  }
}
setInterval(()=>{void loadStations();},5000);
let lastCanvasW=0,lastCanvasH=0,lastCanvasDpr=0,lastWaveNote='';
function drawWave(){
  const canvas=$('waveform'),ratio=devicePixelRatio||1,w=canvas.clientWidth,h=canvas.clientHeight;
  if(w<=0||h<=24)return;
  if(w!==lastCanvasW||h!==lastCanvasH||ratio!==lastCanvasDpr){
    canvas.width=Math.round(w*ratio);canvas.height=Math.round(h*ratio);
    lastCanvasW=w;lastCanvasH=h;lastCanvasDpr=ratio;
  }
  const ctx=canvas.getContext('2d');
  ctx.setTransform(ratio,0,0,ratio,0,0);
  ctx.clearRect(0,0,w,h);
  const plotHeight=h-24;
  ctx.strokeStyle='#cccccc';ctx.lineWidth=.5;
  ctx.beginPath();
  for(let x=0;x<=w;x+=w/6){ctx.moveTo(x,0);ctx.lineTo(x,plotHeight);}
  for(let a=0;a<3;a++){const mid=(a+.5)*plotHeight/3;ctx.moveTo(0,mid);ctx.lineTo(w,mid);}
  ctx.stroke();
  ctx.fillStyle='#666666';ctx.font='14px sans-serif';ctx.fillText('−30秒',0,h-2);ctx.textAlign='right';ctx.fillText('現在',w,h-2);ctx.textAlign='left';
  const n=points.length;
  if(!n){ctx.fillStyle='#666666';ctx.font='16px sans-serif';ctx.fillText('波形データ待機中',w/2-64,plotHeight/2);return;}
  const endT=Math.max(Date.now()-250,points[n-1].t);
  const startT=endT-30000;
  // Single zero-allocation pass for 3-axis means and max gravity-removed amplitude
  let sx=0,sy=0,sz=0;
  for(let i=0;i<n;i++){const p=points[i].p;sx+=p[0];sy+=p[1];sz+=p[2];}
  const mx=sx/n,my=sy/n,mz=sz/n;
  let max=0.1;
  for(let i=0;i<n;i++){
    const p=points[i].p;
    const dx=Math.abs(p[0]-mx),dy=Math.abs(p[1]-my),dz=Math.abs(p[2]-mz);
    if(dx>max)max=dx;if(dy>max)max=dy;if(dz>max)max=dz;
  }
  const means=[mx,my,mz],colorsAxis=['#0017c1','#197a4b','#6f23d0'],dashes=[[],[6,3],[2,3]];
  const scaleX=w/30000,ampScale=(plotHeight/3)*0.4/max;
  for(let a=0;a<3;a++){
    const mid=(a+0.5)*plotHeight/3,mean=means[a];
    ctx.strokeStyle=colorsAxis[a];ctx.lineWidth=1.5;ctx.setLineDash(dashes[a]);
    ctx.beginPath();
    let prev=null,pxCol=-1,minV=Infinity,maxV=-Infinity,hasCol=false;
    const flushCol=()=>{
      if(!hasCol)return;
      const yMin=mid-minV*ampScale,yMax=mid-maxV*ampScale;
      ctx.lineTo(pxCol,yMin);
      if(yMax!==yMin)ctx.lineTo(pxCol,yMax);
      hasCol=false;minV=Infinity;maxV=-Infinity;
    };
    for(let i=0;i<n;i++){
      const point=points[i];
      if(point.t<startT-100){prev=point;continue;}
      const x=(point.t-startT)*scaleX;
      const col=Math.floor(x);
      const val=point.p[a]-mean;
      const seqGap=prev&&prev.seq!=null&&point.seq!=null&&((point.seq-prev.seq)>>>0)>2;
      const isBreak=!prev||seqGap||point.t-prev.t>1000;
      if(isBreak){
        flushCol();
        ctx.moveTo(x,mid-val*ampScale);
        pxCol=col;minV=val;maxV=val;hasCol=true;
      }else if(col===pxCol){
        if(val<minV)minV=val;
        if(val>maxV)maxV=val;
        hasCol=true;
      }else{
        flushCol();
        pxCol=col;minV=val;maxV=val;hasCol=true;
      }
      prev=point;
    }
    flushCol();
    ctx.stroke();
  }
  ctx.setLineDash([]);
  const note=`単位 gal · 各軸の平均値を除去 · ±${max.toFixed(2)} gal`;
  if(note!==lastWaveNote){lastWaveNote=note;$('wave-note').textContent=note;}
}
new ResizeObserver(drawWave).observe($('waveform'));setInterval(()=>{trimWave();drawWave();},1000);
const events=new Map();
const announce=setupEarthquakeAudio($('earthquake-audio'),$('earthquake-audio-status'));
let historyInitialized=false;
function stationDisplayMode(historical){
  const sidebar=$('station-sidebar');
  sidebar.classList.toggle('historical-mode',historical);
  $('station-content').inert=historical;
  $('station-history-note').hidden=!historical;
}

function showLive(reset=true){
  stationDisplayMode(false);
  selectedEvent=null;map.removeLayer(earthquakeLayer);earthquakeLayer.clearLayers();liveLayer.addTo(map);
  $('distribution-details').hidden=true;
  $('map').setAttribute('aria-label','MK-NET観測点の参考震度を示す地図');
  $('legend-title').textContent='参考震度';$('legend-note').textContent='灰色：未受信・停止中';
  renderEarthquakes();if(reset)map.setView([36.7,137.8],5);
}
async function selectEarthquake(e){
  stationDisplayMode(true);
  const key=eventKey(e);selectedEvent=key;renderEarthquakes();
  map.removeLayer(liveLayer);earthquakeLayer.clearLayers();earthquakeLayer.addTo(map);
  $('map').setAttribute('aria-label','選択した地震の震央と気象庁発表の震度分布を示す地図');
  $('legend-title').textContent='発表震度';$('legend-note').textContent='× 震央 / 数字 各地の震度';
  const hypo=e.earthquake?.hypocenter;
  $('distribution-details').hidden=true;
  const locations=[];
  if(validCoordinate(hypo?.latitude,hypo?.longitude)){
    locations.push([hypo.latitude,hypo.longitude]);
    const label=document.createElement('span');label.textContent=`震央：${hypo.name||'名称不明'}`;
    L.marker(locations[0],{icon:L.divIcon({className:'epicenter-marker',html:'×',iconSize:[40,40],iconAnchor:[20,20]}),title:label.textContent,zIndexOffset:1000}).bindTooltip(label).addTo(earthquakeLayer);
  }
  let catalog=[],failed=false;
  try{catalogPromise??=fetch('/data/intensity-stations.json').then(r=>{if(!r.ok)throw Error();return r.json();}).then(d=>d.stations);catalog=await catalogPromise;}catch{catalogPromise=null;failed=true;}
  if(selectedEvent!==key)return;
  const located=locatePoints(e.points,catalog);let count=0;
  $('distribution-list').replaceChildren();
  for(const p of located.sort((a,b)=>b.scale-a.scale)){
    const row=document.createElement('p');row.className='distribution-row';row.textContent=`震度${p.label}　${p.pref} ${p.addr}${p.isArea?'（区域）':!p.coordinates?'（位置未特定）':''}`;$('distribution-list').append(row);
    if(!p.coordinates)continue;
    count++;locations.push(p.coordinates);
    const label=document.createElement('span');label.textContent=`${p.pref} ${p.addr} · 震度${p.label}${p.scale===46?'（震度情報未入手）':''}`;
    // Only the fixed scale label is HTML; all external names use textContent.
    const marker=L.marker(p.coordinates,{icon:L.divIcon({className:'quake-marker',html:p.scale===46?'5弱?':p.label,iconSize:[32,32],iconAnchor:[16,16]}),title:label.textContent}).bindTooltip(label).addTo(earthquakeLayer);
    marker.getElement()?.style.setProperty('--color',color(p.scale===46?'5弱':p.label));
  }
  $('distribution-details').hidden=!located.length;
  const unlocated=located.length-count;
  $('distribution-details').querySelector('summary').textContent=`各地の震度（地図に ${count} / ${located.length} 地点表示）${unlocated?`・位置未特定 ${unlocated} 件`:''}${failed?'・座標データ取得失敗':''}`;
  if(locations.length)fitMap(locations,10);else map.setView([36.7,137.8],5);
  if(matchMedia('(max-width: 1099px)').matches)$('monitor').scrollIntoView({block:'start'});
}
function earthquake(event,history=false){if(rememberEvent(events,event)){renderEarthquakes();renderUrgent();if(shouldAnnounce(event,{history,initialized:historyInitialized}))announce(event);}}
let urgentSignature='';
function renderUrgent(){
  const alerts=activeWarnings(events),signature=alerts.map(e=>e.id).join('|');if(signature===urgentSignature)return;urgentSignature=signature;
  const box=$('urgent-alert');box.replaceChildren();box.hidden=!alerts.length;
  if(!alerts.length)return;
  box.classList.toggle('training',alerts.every(e=>e.test));
  for(const e of alerts){const view=eventText(e),row=document.createElement('div'),title=document.createElement('strong'),detail=document.createElement('span');title.textContent=view.title;detail.textContent=view.lines.join(' / ');row.append(title,detail);box.append(row);}
  const link=document.createElement('a');link.href='https://www.jma.go.jp/bosai/';link.target='_blank';link.rel='noopener noreferrer';link.textContent='気象庁の最新情報 ↗';box.append(link);
}
setInterval(renderUrgent,1000);
function renderEarthquakes(){
  const focusedKey=document.activeElement?.closest('#earthquakes button')?.dataset.eventKey;
  $('earthquakes').replaceChildren();
  const recent=[...events.values()].sort((a,b)=>String(b.time).localeCompare(String(a.time))).slice(0,20);
  for(const e of recent){const item=document.createElement(e.code===551?'button':'article');item.className='earthquake-item';const title=document.createElement('strong');
    if(e.code===551){const active=selectedEvent===eventKey(e);item.type='button';item.dataset.eventKey=eventKey(e);item.setAttribute('aria-pressed',String(active));item.setAttribute('aria-controls','map');item.title=active?'もう一度クリックするとライブ表示に戻ります':'クリックすると震度分布を表示します';item.onclick=()=>{if(selectedEvent===eventKey(e))showLive(false);else void selectEarthquake(e);};
      title.textContent=(e.issue?.type==='練習'?'【訓練】':'')+(e.earthquake?.hypocenter?.name||'震源情報');
      const body=document.createElement('p');body.className='earthquake-meta';const scale=document.createElement('span');scale.className='quake-scale';scale.textContent='震度 '+p2pScale(e.earthquake?.maxScale);scale.style.background=color(p2pScale(e.earthquake?.maxScale));const mag=document.createElement('span');mag.textContent='M'+(e.earthquake?.hypocenter?.magnitude>=0?e.earthquake.hypocenter.magnitude:'不明');body.append(scale,mag);
      const date=document.createElement('p');date.className='tiny';date.textContent=e.earthquake?.time||e.time;item.append(title,body,date);
    }else{const view=eventText(e);item.classList.add('bulletin');if(e.code===556)item.classList.add(e.test?'bulletin-training':e.cancelled?'bulletin-cancelled':'bulletin-warning');title.textContent=view.title;item.append(title);for(const line of view.lines){const p=document.createElement('p');p.textContent=line;item.append(p);}const note=document.createElement('p');note.className='tiny';note.textContent='気象庁発表 / P2P地震情報（履歴を含む）';item.append(note);}
    $('earthquakes').append(item);
  }
  if(focusedKey)[...$('earthquakes').querySelectorAll('button')].find(b=>b.dataset.eventKey===focusedKey)?.focus({preventScroll:true});
}
let p2pSocket,p2pRetries=0;
function connectP2p(){const ws=p2pSocket=new WebSocket('wss://api.p2pquake.net/v2/ws');ws.onopen=()=>{p2pRetries=0;$('p2p-status').textContent='地震情報：リアルタイム配信';void loadEarthquakes();};ws.onmessage=e=>{try{earthquake(JSON.parse(e.data));}catch{}};ws.onclose=()=>{$('p2p-status').textContent='地震情報：再接続中（履歴を定期取得）';setTimeout(connectP2p,Math.min(60000,5000*2**Math.min(p2pRetries++,4))+Math.random()*1000);};ws.onerror=()=>ws.close();}
let historyLoading=false;
async function loadEarthquakes(){if(historyLoading)return;historyLoading=true;try{const r=await fetch(historyUrl(),{cache:'no-store',signal:AbortSignal.timeout(10000)});if(!r.ok)throw Error();const entries=await r.json();if(!Array.isArray(entries))throw Error();if(!entries.length&&!events.size)$('earthquakes').textContent='最近の地震情報はありません';entries.slice().reverse().forEach(e=>earthquake(e,true));historyInitialized=true;}catch{if(!events.size)$('earthquakes').textContent='過去の地震情報を取得できませんでした';}finally{historyLoading=false;}}
// Supplement the socket even when it appears open, to recover missed messages.
const trainingPreview=import.meta.env.DEV&&new URL(location.href).searchParams.get('p2p-preview')==='training';
setInterval(()=>{if(!trainingPreview)void loadEarthquakes();},30000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&!trainingPreview)void loadEarthquakes();});
window.addEventListener('online',()=>{if(!trainingPreview)void loadEarthquakes();});
if(swReady)swReady.catch(()=>{$('push-status').textContent='PWAの初期化に失敗しました';});
async function removePush(){const saved=JSON.parse(localStorage.getItem('mk-push')||'null');if(saved){const r=await fetch(apiUrl('/api/v1/push/subscriptions/'+saved.id),{method:'DELETE',headers:{Authorization:`Bearer ${saved.token}`}});if(!r.ok&&r.status!==401)throw Error('通知の解除に失敗しました');localStorage.removeItem('mk-push');}$('disable-push').hidden=true;}
$('enable-push').onclick=async()=>{try{
  if(!selected)throw Error('観測点を選んでください');if(!swReady||!('PushManager'in window)||!('Notification'in window))throw Error('この端末はWeb Pushに対応していません。iOSではホーム画面への追加が必要です。');if(!config.vapidPublicKey)throw Error('サーバーの通知設定が完了していません');
  if(await Notification.requestPermission()!=='granted')throw Error('ブラウザーの通知許可を確認してください');
  await removePush();const sw=await swReady;let subscription=await sw.pushManager.getSubscription();if(!subscription){const key=Uint8Array.from(atob(config.vapidPublicKey.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));subscription=await sw.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:key});}
  const r=await fetch(apiUrl('/api/v1/push/subscriptions'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({stationId:selected,threshold:Number($('threshold').value),subscription})});if(!r.ok)throw Error('通知登録に失敗しました');const saved=await r.json();localStorage.setItem('mk-push',JSON.stringify(saved));$('disable-push').hidden=false;$('push-status').textContent='選択地点の通知を設定しました。通信・端末の状態で遅延する場合があります。';
}catch(e){$('push-status').textContent=e.message;}};
$('disable-push').onclick=()=>removePush().then(()=>{$('push-status').textContent='通知を解除しました';}).catch(e=>{$('push-status').textContent=e.message;});
$('disable-push').hidden=!localStorage.getItem('mk-push');
void loadStations();connect();
if(import.meta.env.DEV&&new URL(location.href).searchParams.get('p2p-preview')==='training'){
  const time=new Date(Date.now()+9*3600000).toISOString().slice(0,19).replace('T',' ').replaceAll('-','/');
  earthquake({code:556,id:'local-training-preview',time,test:true,cancelled:false,issue:{time,eventId:'local-training-preview',serial:'1'},earthquake:{hypocenter:{name:'表示テスト用の震源（実際の地震ではありません）'}},areas:[{pref:'東京都',name:'東京地方（表示テスト）'}]});
  $('p2p-status').textContent='訓練表示テスト・外部地震配信への接続なし';
}else{connectP2p();void loadEarthquakes();}
