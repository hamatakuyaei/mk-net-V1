// Direct HTTPS delivery from Workers. Never route login codes through the origin PC.
export async function sendLoginCode(env,email,code){
  if(!env.SCW_SECRET_KEY||!env.SCW_PROJECT_ID||!env.MAIL_FROM)throw Error('mail not configured');
  if(typeof email!=='string'||email.length>254||! /^[^\s<>@,;\r\n]+@[^\s<>@,;\r\n]+\.[^\s<>@,;\r\n]+$/.test(email)||!/^\d{8}$/.test(code))throw Error('invalid login mail');
  const response=await fetch('https://api.scaleway.com/transactional-email/v1alpha1/regions/fr-par/emails',{
    method:'POST',redirect:'manual',signal:AbortSignal.timeout(15000),
    headers:{'X-Auth-Token':env.SCW_SECRET_KEY,'Content-Type':'application/json'},
    body:JSON.stringify({
      project_id:env.SCW_PROJECT_ID,
      from:{email:env.MAIL_FROM,name:env.MAIL_FROM_NAME||'MK-NETシステム'},
      to:[{email}],subject:'MK-NET ログイン確認コード',
      text:`MK-NETの確認コードは ${code} です。\n\n有効期限は10分です。登録・ログイン画面へこの8桁のコードを入力してください。コードは他の人へ伝えないでください。\n\nこのメールに心当たりがなければ、操作は不要です。\nMK-NETシステム`,
      send_before:new Date(Date.now()+600000).toISOString()
    })
  });
  if(!response.ok){await response.body?.cancel();console.error('Login email provider rejected request',{status:response.status});throw Error('mail provider unavailable');}
  const result=await response.json();
  if(!Array.isArray(result.emails)||result.emails.length!==1||!result.emails[0].id||!['new','sending','sent'].includes(result.emails[0].status))throw Error('mail provider did not accept message');
}
