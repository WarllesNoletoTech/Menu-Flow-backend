// Credentials identify an application, not a module. Equal complete pairs
// identify the single test application; mismatched pairs are never merged.
export type IfoodApplicationMode = 'shared' | 'independent' | 'conflict';
export function ifoodApplicationMode(): IfoodApplicationMode {
  const pId=process.env.IFOOD_CLIENT_ID?.trim(),pSecret=process.env.IFOOD_CLIENT_SECRET?.trim();
  const lId=process.env.IFOOD_LOGISTICS_CLIENT_ID?.trim(),lSecret=process.env.IFOOD_LOGISTICS_CLIENT_SECRET?.trim();
  if(!pId||!pSecret||!lId||!lSecret)return 'independent';
  if(pId===lId&&pSecret===lSecret)return 'shared';
  if(pId===lId||pSecret===lSecret||lSecret===process.env.IFOOD_WEBHOOK_SECRET?.trim())return 'conflict';
  return 'independent';
}
export function sharedIfoodApplication(){
  return process.env.IFOOD_PDV_ENABLED==='true'&&process.env.IFOOD_LOGISTICS_ENABLED==='true'&&ifoodApplicationMode()==='shared';
}
export function ifoodSigningKey(module:'PDV'|'LOGISTICS'){
  return module==='PDV'||sharedIfoodApplication()
    ? process.env.IFOOD_WEBHOOK_SECRET?.trim()||process.env.IFOOD_CLIENT_SECRET?.trim()||''
    : process.env.IFOOD_LOGISTICS_CLIENT_SECRET?.trim()||'';
}
