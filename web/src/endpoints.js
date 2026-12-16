// Realtime traffic connects directly to the MK-Net v2 ingest server (coalesced binary frames = 10 Hz WS traffic for 120 Hz data).
export const realtimeBase=(import.meta.env.VITE_REALTIME_BASE_URL||location.origin).replace(/\/$/,'');
export const apiUrl=path=>realtimeBase+path;
export const websocketUrl=realtimeBase.replace(/^http/,'ws')+'/v1/mknet?role=subscriber&coalesce=1';
