// Only public, direct HTTPS files are supported. The server never fetches these URLs;
// Meta fetches the attachment itself through the Cloud API.
export type GreetingMenuType = 'none' | 'image' | 'document';
export type GreetingMenu = { type: 'image' | 'document'; url: string };
export function parseGreetingMenu(type: unknown, rawUrl: unknown): GreetingMenu | undefined {
  if (type === undefined || type === 'none') return undefined;
  if (type !== 'image' && type !== 'document') throw new Error('Escolha imagem ou PDF para o cardápio.');
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.trim().length > 2000) throw new Error('Informe a URL pública direta do cardápio (HTTPS).');
  let url: URL;
  try { url = new URL(rawUrl.trim()); } catch { throw new Error('URL do cardápio inválida.'); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i.test(host) || /\.(?:local|localhost|internal|test|invalid|example|onion|lan|home|corp)$/i.test(host)) throw new Error('Use um endereço HTTPS público, sem credenciais ou fragmentos.');
  const extension = url.pathname.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  if (extension && !(type === 'document' ? ['pdf'] : ['jpg','jpeg','png']).includes(extension)) throw new Error(type === 'document' ? 'O arquivo deve ser um PDF.' : 'A imagem deve ser JPG ou PNG.');
  return { type, url: url.href };
}
export function configuredGreetingMenu(connection: {greetingMenuType?:unknown; greetingMenuUrl?:unknown}|null|undefined): GreetingMenu|undefined {
  try { return parseGreetingMenu(connection?.greetingMenuType, connection?.greetingMenuUrl); } catch { return undefined; }
}
export function sameGreetingMenu(a: GreetingMenu|undefined,b: GreetingMenu|undefined) { return !!a&&!!b&&a.type===b.type&&a.url===b.url; }
export function greetingMenuKey(parentKey: string) { return `menu-media:${parentKey}`; }
export function greetingMenuLabel(menu: GreetingMenu) { return menu.type==='document'?'📄 Cardápio (PDF)':'🖼️ Cardápio (imagem)'; }
export function greetingMenuPayload(menu: GreetingMenu) {
  return menu.type === 'image' ? {type:'image',image:{link:menu.url}} : {type:'document',document:{link:menu.url,filename:'Cardapio.pdf'}};
}
export function greetingDelivered(status: unknown) { return status === 'sent' || status === 'delivered' || status === 'read'; }

// Uploaded bytes never appear in settings, queue rows or public URLs.
export const DEFAULT_GREETING_MENU_LIMIT=3;
export const MAX_GREETING_MENU_FILES=10;
export const MAX_GREETING_FILE_BYTES=5*1024*1024;
// Base64 expands by 4/3; stay below MongoDB's 16 MiB document limit.
export const MAX_GREETING_TOTAL_BYTES=10*1024*1024;
export type UploadedGreetingMenu={type:'image'|'document';fileId:string;name:string;mime:'image/jpeg'|'image/png'|'application/pdf';size:number};
export type GreetingAttachment=GreetingMenu|UploadedGreetingMenu;
export type GreetingUpload={buffer:Buffer;originalname:string;mimetype:string;size:number};
export function greetingLimit(value:unknown){return typeof value==='number'&&Number.isInteger(value)&&value>=0&&value<=MAX_GREETING_MENU_FILES?value:DEFAULT_GREETING_MENU_LIMIT;}
export function validateGreetingLimit(value:unknown){if(typeof value!=='number'||!Number.isInteger(value)||value<0||value>MAX_GREETING_MENU_FILES)throw new Error('Informe um limite inteiro de 0 a 10 arquivos.');return value;}
export function isUploaded(menu:GreetingAttachment):menu is UploadedGreetingMenu{return 'fileId' in menu;}
export function attachmentId(menu:GreetingAttachment){return isUploaded(menu)?menu.fileId:'legacy';}
export function listGreetingMenus(connection:{greetingMenuType?:unknown;greetingMenuUrl?:unknown;greetingMenus?:GreetingAttachment[]}|null|undefined):GreetingAttachment[]{
  if(Array.isArray(connection?.greetingMenus))return connection.greetingMenus.slice(0,MAX_GREETING_MENU_FILES);
  const old=configuredGreetingMenu(connection);return old?[old]:[];
}
export function activeGreetingMenus(connection:Parameters<typeof listGreetingMenus>[0]&{greetingMenuLimit?:unknown}){return listGreetingMenus(connection).slice(0,greetingLimit(connection?.greetingMenuLimit));}
export function sameAttachment(a:GreetingAttachment,b:GreetingAttachment){return isUploaded(a)?isUploaded(b)&&a.fileId===b.fileId&&a.type===b.type:!isUploaded(b)&&sameGreetingMenu(a,b);}
export function uploadedTotal(menus:GreetingAttachment[]){return menus.reduce((sum,m)=>sum+(isUploaded(m)?m.size:0),0);}
// Multipart parsers can decode UTF-8 filenames as Latin-1. Repair only a reversible,
// valid UTF-8 sequence; leave already-correct names unchanged.
export function normalizeGreetingFilename(name:string):string{
 if(!/[ÃÂ]/.test(name)||[...name].some(ch=>ch.codePointAt(0)!>255))return name;
 const bytes=Buffer.from(name,'latin1');const decoded=bytes.toString('utf8');
 return !decoded.includes('\uFFFD')&&Buffer.from(decoded,'utf8').equals(bytes)?decoded.normalize('NFC'):name;
}
export function validateGreetingUpload(file:GreetingUpload|undefined,fileId:string):UploadedGreetingMenu {
  if(!file||!Buffer.isBuffer(file.buffer)||!file.buffer.length||file.buffer.length>MAX_GREETING_FILE_BYTES||file.size!==file.buffer.length)throw new Error('Envie um arquivo de até 5 MB.');
  const b=file.buffer;const name=normalizeGreetingFilename(String(file.originalname||'cardapio')).replace(/[^\p{L}\p{N} ._()-]/gu,'_').slice(0,100);
  const pdf=b.subarray(0,5).toString()==='%PDF-'&&/%%EOF\s*$/.test(b.subarray(-1024).toString('latin1'));
  const png=b.length>=24&&b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))&&b.subarray(12,16).toString()==='IHDR';
  const jpg=b.length>=4&&b[0]===255&&b[1]===216&&b[2]===255&&b[b.length-2]===255&&b[b.length-1]===217;
  const mime=pdf?'application/pdf':png?'image/png':jpg?'image/jpeg':undefined;
  if(!mime||file.mimetype!==mime||!(mime==='application/pdf'?/\.pdf$/i:mime==='image/png'?/\.png$/i:/\.jpe?g$/i).test(name))throw new Error('Envie um PDF, JPG ou PNG válido.');
  return {type:pdf?'document':'image',fileId,name,mime,size:b.length};
}
export function ensureGreetingCapacity(menus:GreetingAttachment[],limit:number,upload:UploadedGreetingMenu){
  if(menus.length>=limit)throw new Error('Limite de arquivos definido pelo administrador atingido.');
  if(uploadedTotal(menus)+upload.size>MAX_GREETING_TOTAL_BYTES)throw new Error('Limite total de 10 MB atingido. Remova ou reduza os arquivos.');
}
export function uploadedGreetingPayload(menu:UploadedGreetingMenu,mediaId:string){return menu.type==='image'?{type:'image',image:{id:mediaId}}:{type:'document',document:{id:mediaId,filename:menu.name}};}
