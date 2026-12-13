export function apiPreflight(request){
  if(request.method!=='OPTIONS'||!new URL(request.url).pathname.startsWith('/api/v1/'))return null;
  return withApiCors(new Response(null,{status:204}));
}
export function withApiCors(response){
  const result=new Response(response.body,response);
  result.headers.set('Access-Control-Allow-Origin','*');
  result.headers.set('Access-Control-Allow-Methods','GET, POST, DELETE, OPTIONS');
  result.headers.set('Access-Control-Allow-Headers','Authorization, Content-Type');
  result.headers.set('Access-Control-Max-Age','86400');
  return result;
}
