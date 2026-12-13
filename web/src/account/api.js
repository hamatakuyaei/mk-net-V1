export const messages={
  'invalid email address':'メールアドレスを確認してください。',
  'login request rate limit':'送信回数が上限に達しました。1分以上あけて再試行してください。繰り返し失敗する場合は15分ほどお待ちください。',
  'invalid or expired code':'コードが一致しないか、有効期限または試行回数を超えています。新しいコードを取得してください。',
  'email delivery unavailable':'確認メールを送信できませんでした。時間をあけて再試行してください。',
  'user authentication required':'ログインが必要です。メールアドレスでログインし直してください。',
  'station not found':'この地震計は見つからないか、操作する権限がありません。',
  'station capacity reached':'地震計の登録上限に達しています。1アカウント20台まで登録できます。',
};
export async function accountFetch(path,{method='GET',body}={}){
  const r=await fetch('/api/v1/'+path,{method,credentials:'same-origin',headers:{'Content-Type':'application/json','X-MK-Request':'1'},...(body?{body:JSON.stringify(body)}:{})});
  const data=await r.json();if(!r.ok)throw Object.assign(Error(messages[data.error]||`操作できませんでした（${r.status}）。入力内容を確認して再試行してください。`),{status:r.status});return data;
}
