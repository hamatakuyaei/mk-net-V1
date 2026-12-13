import '../navigation.js';
import {websocketUrl} from '../endpoints.js';
import '../document.css';
function start(){
  document.getElementById('websocket-url').textContent=websocketUrl;
  if(!window.SwaggerUIBundle){document.getElementById('swagger-ui').textContent='Swagger UIを読み込めませんでした。上のリンクからJSON仕様を確認できます。';return;}
  window.SwaggerUIBundle({url:'/openapi.json',dom_id:'#swagger-ui',deepLinking:true,validatorUrl:null,persistAuthorization:false,supportedSubmitMethods:['get'],docExpansion:'list',defaultModelsExpandDepth:0,displayRequestDuration:true,syntaxHighlight:{activated:true,theme:'idea'}});
}
if(document.readyState==='complete')start();else addEventListener('load',start,{once:true});
