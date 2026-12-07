/** Only map links are stored. Never fetch or expand user-provided URLs on the server. */
export function safeDeliveryMap(value: unknown): string | undefined {
 if(typeof value!=='string'||value.length>1000)return;
 try {const u=new URL(value.trim());if(u.protocol!=='https:'||u.username||u.password||u.port)return;
 const host=u.hostname.toLowerCase();
 if(host==='maps.app.goo.gl'&&/^\/[A-Za-z0-9_-]+\/?$/.test(u.pathname))return u.href;
 if(host==='goo.gl'&&/^\/maps\/[A-Za-z0-9_-]+\/?$/.test(u.pathname))return u.href;
 if(['www.google.com','google.com','maps.google.com','www.google.com.br','google.com.br','maps.google.com.br'].includes(host)&& (u.pathname==='/maps'||u.pathname.startsWith('/maps/')|| (host.startsWith('maps.')&&u.pathname==='/'))&&!u.searchParams.has('url')&&!u.searchParams.has('redirect'))return u.href;
 }catch{}return undefined;
}
export function coordinatesMap(lat:unknown,lng:unknown):string|undefined {
 if(typeof lat!=='number'||typeof lng!=='number'||!Number.isFinite(lat)||!Number.isFinite(lng)||Math.abs(lat)>90||Math.abs(lng)>180)return;
 return `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
}
export function incomingMap(text:string){for(const match of text.matchAll(/https:\/\/[^\s<>]+/gi)){const url=safeDeliveryMap(match[0].replace(/[),.!;]+$/,''));if(url)return url;}return undefined;}
