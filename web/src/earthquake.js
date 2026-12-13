// P2Pquake v2 uses station names, not coordinates. Only exact normalized matches
// within the same prefecture are plotted; ambiguous/unknown locations stay in text.
export const prefectures='北海道 青森県 岩手県 宮城県 秋田県 山形県 福島県 茨城県 栃木県 群馬県 埼玉県 千葉県 東京都 神奈川県 新潟県 富山県 石川県 福井県 山梨県 長野県 岐阜県 静岡県 愛知県 三重県 滋賀県 京都府 大阪府 兵庫県 奈良県 和歌山県 鳥取県 島根県 岡山県 広島県 山口県 徳島県 香川県 愛媛県 高知県 福岡県 佐賀県 長崎県 熊本県 大分県 宮崎県 鹿児島県 沖縄県'.split(' ');
export const normalizeName=name=>String(name??'').normalize('NFKC').replace(/[＊*\s]/g,'');
export function p2pScale(value){return ({0:'0',10:'1',20:'2',30:'3',40:'4',45:'5弱',46:'5弱以上（推定）',50:'5強',55:'6弱',60:'6強',70:'7'})[value]??'不明';}
export function validCoordinate(lat,lon){return Number.isFinite(lat)&&Number.isFinite(lon)&&Math.abs(lat)<=90&&Math.abs(lon)<=180;}
export function locatePoints(points,catalog){
  const index=new Map();
  for(const s of catalog){const key=`${prefectures[s.pref-1]}:${normalizeName(s.name)}`;const list=index.get(key)||[];list.push(s);index.set(key,list);}
  return (points||[]).map(p=>{
    const matches=p.isArea?[]:index.get(`${p.pref}:${normalizeName(p.addr)}`)||[];
    const coordinates=matches.length===1&&validCoordinate(matches[0].lat,matches[0].lon)?[matches[0].lat,matches[0].lon]:null;
    return {...p,coordinates,label:p2pScale(p.scale)};
  });
}
