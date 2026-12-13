import {writeFile} from 'node:fs/promises';
const ref=name=>({$ref:`#/components/schemas/${name}`});
const string={type:'string'},number={type:'number'},integer={type:'integer'},boolean={type:'boolean'};
const object=(properties,required=[])=>({type:'object',properties,required});
const array=items=>({type:'array',items});
const json=schema=>({'application/json':{schema}});
const response=(schema,description='成功')=>({description,content:json(schema)});
const errors={400:response(ref('Error'),'入力不正'),401:response(ref('Error'),'認証が必要'),404:response(ref('Error'),'対象なし'),429:response(ref('Error'),'レート制限'),500:response(ref('Error'),'内部エラー・保存枠不足等'),503:response(ref('Error'),'一時利用不可')};
const id={name:'id',in:'path',required:true,schema:{type:'string',pattern:'^[a-z0-9-]{3,40}$'},example:'mk-001'};
const operation=(summary,schema,extra={})=>({summary,responses:{200:response(schema),...errors},...extra});
const body=schema=>({required:true,content:json(schema)});
const security=name=>[{[name]:[]}];
const sensor=object({model:{...string,maxLength:80},rangeG:{...number,exclusiveMinimum:true,minimum:0,description:'測定範囲 ±g。クラウド登録では必須。'},resolutionBits:{...number,nullable:true},noiseDensityUgSqrtHz:{...number,nullable:true}},['model','rangeG','resolutionBits','noiseDensityUgSqrtHz']);
const station=object({id:{...string,pattern:'^[a-z0-9-]{3,40}$'},name:{...string,minLength:1,maxLength:80},latitude:{...number,minimum:-90,maximum:90},longitude:{...number,minimum:-180,maximum:180},sampleRate:{...number,minimum:50,maximum:240},sensor,installation:{...string,maxLength:200},demo:{...boolean,default:false}},['id','name','latitude','longitude','sampleRate','sensor','installation']);
const schemas={
  Error:object({error:string,lastSequence:{...integer,description:'409時。次の番号はこの値+1。'}}),
  Station:station,
  PublicRegistration:object({...Object.fromEntries(Object.entries(station.properties).filter(([k])=>k!=='id')),consent:{type:'boolean',enum:[true],description:'観測点情報と送信データの公開を確認。'}},[...station.required.filter(k=>k!=='id'),'consent']),
  Status:object({online:boolean,ready:boolean,intensity:{...number,nullable:true},class:{...string,nullable:true,enum:['0','1','2','3','4','5弱','5強','6弱','6強','7',null]},pgaGal:{...number,nullable:true},lastSampleAt:{...number,nullable:true},windowSeconds:number,clipped:boolean}),
  PublicStation:{allOf:[ref('Station'),object({status:ref('Status')})]},
  Batch:object({sequence:{...integer,minimum:0,maximum:Number.MAX_SAFE_INTEGER},startedAt:{...number,description:'UTC Unix epoch ミリ秒。受信時刻の前後120秒以内。'},sampleRate:{...number,minimum:50,maximum:240,description:'観測点の登録値と一致。'},unit:{type:'string',enum:['gal']},sensorModel:{type:'string',description:'任意。指定時は登録機種と一致する必要があります。LSM6DSV16X/TRは同一機種扱い。切替途中の混在防止に使用。'},samples:{...array({...array(number),minItems:3,maxItems:3}),minItems:1,maxItems:480,description:'[水平①,水平②,上下]。等間隔・最大2秒分。各軸はセンサー範囲内。重力込み可。終端は5秒より先の未来不可。'}},['sequence','startedAt','sampleRate','unit','samples']),
  Health:object({ok:boolean,version:string,backend:string,pcRequired:boolean,waveformStorage:{type:'string',enum:['memory']},waveformRetentionSeconds:{type:'integer',enum:[120]},storageReadOnly:boolean,pushPaused:boolean}),
  PushRequest:object({stationId:string,threshold:{...number,enum:[.5,1.5,2.5,3.5,4.5,5,5.5,6,6.5]},subscription:object({endpoint:{...string,format:'uri',description:'ブラウザーPushManagerが返すHTTPS URL。'},keys:object({p256dh:string,auth:string},['p256dh','auth'])},['endpoint','keys'])},['stationId','threshold','subscription']),
};
const spec={openapi:'3.0.3',info:{title:'MK-NET 公開API',version:'1.1.0',description:'試験運用中。時刻はUTC epochミリ秒、加速度はgal、座標はWGS84。波形はDBへ新規保存せず120秒だけメモリ保持し、再起動で消失します。管理情報の保存枠が不足すると登録・通知変更等が失敗する場合があります。取得・投稿APIはCORSに対応しています。一般参加は管理者キー不要の公開登録を利用します。WebSocket仕様はこのページ下部をご覧ください。'},servers:[{url:(process.env.REALTIME_BASE_URL||'https://mk-net-origin.nittc.jp')+'/api/v1',description:'自鯖の公開API（Tunnel直通）'}],tags:[{name:'状態'},{name:'観測点'},{name:'加速度'},{name:'通知'}],paths:{
  '/health':{get:operation('稼働状態・保存方式・通知停止状態',ref('Health'),{tags:['状態']})},
  '/config':{get:operation('公開設定',object({vapidPublicKey:{...string,nullable:true},referenceWindowSeconds:integer,backend:string,publicRegistration:object({enabled:boolean,url:string,maximumStations:integer,perIpPerDay:integer,metadataStorage:string})}),{tags:['状態']})},
  '/stations':{get:operation('公開観測点と現在状態',object({stations:array(ref('PublicStation'))}),{tags:['観測点']}),post:operation('観測点の登録（管理用）',object({station:ref('Station'),token:string}),{tags:['観測点'],security:security('AdminToken'),requestBody:body(ref('Station')),description:'投稿キーは登録時に一度だけ返します。現時点でメタデータ変更APIはありません。',responses:{201:response(object({station:ref('Station'),token:string}),'登録完了。tokenは非公開で保管'),...errors}})},
  '/stations/register':{post:operation('一般参加：観測点を公開登録して投稿キーを取得',object({station:ref('Station'),token:string}),{tags:['観測点'],security:[],requestBody:body(ref('PublicRegistration')),description:'ユーザー登録・管理者キーは不要です。IDはサーバーが生成します（idは送らない）。公開情報への確認consent:trueが必要です。登録情報と鍵ハッシュだけをD1へ保存し、波形は保存しません。投稿キーは一度だけ表示します。試験運用20地点・同じIPからUTC日付で1日3地点、連続登録は1秒以上の間隔をあけてください。ブラウザーからの登録は同一オリジンの参加ページを使ってください。外部プログラムはOriginヘッダーなしで登録できます。',responses:{201:response(object({station:ref('Station'),token:string}),'登録完了。tokenを非公開で保管'),403:response(ref('Error'),'外部オリジンからのブラウザー登録不可'),...errors}})},
  '/stations/{id}/session':{parameters:[id],get:operation('投稿開始番号とサーバー時刻',object({nextSequence:integer,serverTime:number,sensor:station.properties.sensor,sampleRate:number}),{tags:['加速度'],security:security('StationToken'),description:'起動・再接続時に取得してください。sensorとsampleRateは登録済みの機種・測定範囲・サンプルレートで、送信機器の設定との一致確認に使います。番号予約のため、最新受信番号+1より大きい値を返す場合があります。番号はJSの安全な整数範囲内。HTTPSの往復遅延を含むため高精度時刻はNTP等で補ってください。'})},
  '/stations/{id}/samples':{parameters:[id],post:operation('3軸加速度バッチの投稿',object({accepted:integer,sequence:integer,status:ref('Status')}),{tags:['加速度'],security:security('StationToken'),requestBody:body(ref('Batch')),description:'上限128KiB・最大2秒分。連番は増加整数。時刻重複は400。欠損で計算窓をリセットします。連番409時はlastSequence+1またはsessionから再同期してください。60秒連続波形でreadyになります。一般参加地点は10秒間に最大30投稿・15秒分のサンプルまで。超過時は429を返します。',responses:{202:response(object({accepted:integer,sequence:integer,status:ref('Status')}),'受理'),409:response(ref('Error'),'受理済み以下の連番。lastSequenceを返す'),...errors}})},
  '/stations/{id}/latest':{parameters:[id],get:operation('最新バッチと状態',object({station:ref('Station'),status:ref('Status'),batch:{type:'object',nullable:true,allOf:[ref('Batch')]}}),{tags:['加速度'],description:'メモリから取得。再起動直後や120秒以上受信がない場合batchはnullです。'})},
  '/stations/{id}/waveform':{parameters:[id],get:operation('メモリ上の直近波形',object({stationId:string,unit:{type:'string',enum:['gal']},storage:{type:'string',enum:['memory']},batches:array(ref('Batch'))}),{tags:['加速度'],parameters:[{name:'seconds',in:'query',schema:{type:'number',minimum:1,maximum:120,default:60}}],description:'指定窓に重なるバッチ全体を返します。再起動・退避後は空配列となり得ます。'})},
  '/push/subscriptions':{post:operation('観測値の閾値通知を登録',object({id:string,token:string}),{tags:['通知'],requestBody:body(ref('PushRequest')),description:'緊急地震速報の通知ではありません。解除トークンを一度返します。閾値以上で通知し、下回るまで抑止。最短60秒間隔、TTL30秒。欠測・飽和・合成波・60秒未満は対象外。配信は保証されません。保存枠不足中は停止する場合があります。',responses:{201:response(object({id:string,token:string}),'登録完了'),...errors}})},
  '/push/subscriptions/{id}':{parameters:[{name:'id',in:'path',required:true,schema:string}],delete:{summary:'通知登録を解除',tags:['通知'],security:security('SubscriptionToken'),responses:{204:{description:'解除完了（本文なし）'},...errors}}},
},components:{schemas,securitySchemes:Object.fromEntries([['AdminToken','観測点を登録する管理者トークン'],['StationToken','各観測点の投稿トークン'],['SubscriptionToken','登録時に返された通知解除トークン']].map(([k,description])=>[k,{type:'http',scheme:'bearer',description}]))}};
// Account operations are same-origin on the static site's Worker, not the realtime server.
spec.info.version='2.0.0';
spec.info.description='メール確認コードでユーザー登録・ログインし、複数の地震計を管理できます。管理APIは画面と同一オリジン、波形APIは自鯖のTunnelです。波形はDBへ保存せず120秒だけメモリ保持します。地盤増幅率は参考情報で、計測震度には自動補正しません。';
spec.components.securitySchemes.UserSession={type:'apiKey',in:'cookie',name:'__Host-mk_session',description:'メール確認後に設定されるSecure・HttpOnly・SameSite=StrictのセッションCookie。有効7日。'};
Object.assign(station.properties,{locationLabel:{...string,maxLength:200},groundAmplification:{...number,nullable:true,exclusiveMinimum:true,minimum:0,maximum:100},groundAmplificationSource:{...string,maxLength:200},notes:{...string,maxLength:1000}});
Object.assign(sensor.properties,{accuracyMg:{...number,nullable:true,minimum:0,exclusiveMinimum:true},specificationNote:{...string,maxLength:300}});
spec.paths['/stations/register'].post={summary:'廃止：匿名の地震計登録',deprecated:true,responses:{401:response(ref('Error'),'メールログイン後の/account/stationsを使用してください')}};
const accountServer=[{url:'https://mk-net.mk-net.workers.dev/api/v1',description:'アカウント管理（画面と同一オリジン）'}];
const accountOperation=(summary,extra={})=>({summary,tags:['アカウント・地震計管理'],servers:accountServer,security:security('UserSession'),parameters:[{name:'X-MK-Request',in:'header',required:true,schema:{type:'string',enum:['1']}}],responses:{200:response({type:'object'}),...errors},description:'更新リクエストは同一Origin・X-MK-Request: 1・セッションCookieが必要です。公開設定は自鯖へ同期します。synced=falseの場合は反映を確認できていません。',...extra});
spec.tags.push({name:'アカウント・地震計管理'});
spec.paths['/auth/start']={post:accountOperation('メール確認コードを送信',{security:[],requestBody:body(object({email:{...string,format:'email'},consent:{type:'boolean',enum:[true]}},['email','consent'])),responses:{202:response(object({challengeId:string,expiresInSeconds:integer}),'送信受付'),...errors}})};
spec.paths['/auth/verify']={post:accountOperation('確認コードで登録・ログイン',{security:[],requestBody:body(object({challengeId:string,code:{type:'string',pattern:'^[0-9]{8}$'}},['challengeId','code']))})};
spec.paths['/auth/session']={get:accountOperation('ログイン状態を取得',{parameters:[]}),delete:accountOperation('ログアウト')};
const ownerStationProperties=Object.fromEntries(Object.entries(station.properties).filter(([key])=>key!=='id'));
spec.paths['/account/stations']={get:accountOperation('自分が所有する地震計を取得',{parameters:[]}),post:accountOperation('地震計を非公開の下書きとして登録',{requestBody:body(object(ownerStationProperties,station.required.filter(key=>key!=='id'))),responses:{201:response({type:'object'},'地震計と一度だけ表示する投稿キー'),...errors}})};
spec.paths['/account/stations/{id}']={parameters:[id],put:accountOperation('情報編集と公開・非公開設定',{requestBody:body(object({...ownerStationProperties,isPublic:boolean,consent:boolean},[...station.required.filter(key=>key!=='id'),'isPublic']))}),delete:accountOperation('地震計を削除し、投稿キーを失効')};
spec.paths['/account/stations/{id}/key']={parameters:[id],post:accountOperation('投稿キーを再発行（旧キーは失効）')};
const userSchema=object({id:string,email:{...string,format:'email'}},['id','email']);
spec.paths['/auth/verify'].post.responses[200]=response(object({user:userSchema}));
spec.paths['/auth/session'].get.responses[200]=response(object({user:{...userSchema,nullable:true}}));
spec.paths['/account/stations'].get.responses[200]=response(object({stations:array(object({station:ref('Station'),isPublic:boolean,updatedAt:number})),maximumStations:integer}));
spec.paths['/account/stations'].post.responses[201]=response(object({station:ref('Station'),isPublic:boolean,token:string,synced:boolean}),'下書き登録。tokenは一度だけ表示。');
spec.paths['/account/stations/{id}'].put.responses[200]=response(object({station:ref('Station'),isPublic:boolean,synced:boolean}));
spec.paths['/account/stations/{id}/key'].post.responses[200]=response(object({token:string,synced:boolean}));
for(const p of ['/account/stations/{id}','/auth/session']){const op=spec.paths[p].delete||spec.paths[p].post;if(op)op.responses[200]=response(object({ok:boolean,synced:boolean}));}
await writeFile('web/public/openapi.json',JSON.stringify(spec,null,2)+'\n');
