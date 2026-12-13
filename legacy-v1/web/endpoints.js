// Realtime traffic bypasses Workers completely.
export const realtimeBase=(import.meta.env.VITE_REALTIME_BASE_URL||location.origin).replace(/\/$/,'');
export const apiUrl=path=>realtimeBase+path;
export const websocketUrl=realtimeBase.replace(/^http/,'ws')+'/ws';
