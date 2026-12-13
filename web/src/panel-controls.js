export function setupPanels(onLayout=()=>{}){
  const root=document.getElementById('main-content');
  const desktop=matchMedia('(min-width: 1100px)');
  const state={earthquake:{width:288,open:true,id:'earthquake-info',handle:'.resize-left-panel'},station:{width:360,open:true,id:'station-sidebar',handle:'.resize-right-panel'}};
  try{const saved=JSON.parse(localStorage.getItem('mk-panel-widths')||'{}');for(const [name,panel] of Object.entries(state))if(Number.isFinite(saved[name]))panel.width=Math.max(240,Math.min(560,saved[name]));}catch{/* Use defaults when local storage is unavailable. */}
  const save=()=>{try{localStorage.setItem('mk-panel-widths',JSON.stringify(Object.fromEntries(Object.entries(state).map(([name,p])=>[name,p.width]))));}catch{}};
  function maximum(name){const other=state[name==='earthquake'?'station':'earthquake'];return Math.max(240,Math.min(560,innerWidth-(other.open?other.width:48)-384));}
  function layout(){
    if(desktop.matches){for(const name of ['station','earthquake'])state[name].width=Math.max(240,Math.min(maximum(name),state[name].width));}
    for(const [name,panel] of Object.entries(state)){
      document.getElementById(panel.id).hidden=!panel.open;
      document.getElementById('open-'+name).hidden=panel.open;
      const handle=document.querySelector(panel.handle);
      handle.setAttribute('aria-valuemin','240');handle.setAttribute('aria-valuemax',String(maximum(name)));handle.setAttribute('aria-valuenow',String(Math.round(panel.width)));handle.setAttribute('aria-valuetext',`${Math.round(panel.width)}ピクセル`);
      root.style.setProperty(`--${name}-width`,`${panel.width}px`);
      root.dataset[`${name}Open`]=String(panel.open);
    }
    root.style.setProperty('--left-space',state.earthquake.open?`${state.earthquake.width}px`:'48px');
    root.style.setProperty('--right-space',state.station.open?`${state.station.width}px`:'48px');
    onLayout();
  }
  function open(name,focus=false){state[name].open=true;layout();if(focus)document.getElementById('close-'+name).focus();}
  for(const [name,panel] of Object.entries(state)){
    document.getElementById('close-'+name).onclick=()=>{panel.open=false;layout();document.getElementById('open-'+name).focus();};
    document.getElementById('open-'+name).onclick=()=>open(name,true);
    const handle=document.querySelector(panel.handle);
    let drag=null;
    handle.addEventListener('pointerdown',event=>{
      if(!desktop.matches||event.button!==0)return;
      event.preventDefault();event.stopPropagation();handle.focus();
      drag={id:event.pointerId,x:event.clientX,width:panel.width};handle.setPointerCapture(event.pointerId);document.body.classList.add('resizing-panels');
    });
    handle.addEventListener('pointermove',event=>{
      if(!drag||drag.id!==event.pointerId)return;
      panel.width=Math.max(240,Math.min(maximum(name),drag.width+(event.clientX-drag.x)*(name==='earthquake'?1:-1)));layout();
    });
    const finish=()=>{if(!drag)return;drag=null;document.body.classList.remove('resizing-panels');save();};
    handle.addEventListener('pointerup',finish);handle.addEventListener('pointercancel',finish);handle.addEventListener('lostpointercapture',finish);
    handle.addEventListener('keydown',event=>{
      if(!desktop.matches||!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
      event.preventDefault();
      const step=(event.shiftKey?40:16)*(name==='earthquake'?1:-1);
      panel.width=event.key==='Home'?240:event.key==='End'?maximum(name):Math.max(240,Math.min(maximum(name),panel.width+(event.key==='ArrowRight'?step:-step)));
      layout();save();
    });
  }
  addEventListener('resize',layout);desktop.addEventListener('change',layout);layout();
  return {open,padding:()=>desktop.matches?{
    paddingTopLeft:[64,80],
    paddingBottomRight:[32,132]
  }:{paddingTopLeft:[64,80],paddingBottomRight:[32,128]}};
}
