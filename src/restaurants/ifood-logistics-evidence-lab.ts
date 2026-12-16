import { IfoodLogisticsClient, LogisticsHttpError } from './ifood-logistics-client';
import { EvidenceTrace } from './ifood-logistics-evidence';

type Reply={status:number;body?:object;headers?:Record<string,string>};
const order='11111111-1111-4111-8111-111111111111';
const response=(r:Reply)=>new Response(r.body?JSON.stringify(r.body):null,{status:r.status,headers:r.headers});
const token=(value:string):Reply=>({status:200,body:{accessToken:value,expiresIn:3600}});
// Instance-local transport, credentials and recorder. Never global.fetch,
// process.env, a real order, MongoDB, a live client or the iFood network.
class LabClient extends IfoodLogisticsClient{
  readonly rows:EvidenceTrace[]=[];
  calls=0;
  constructor(private readonly replies:Reply[]){super();}
  protected override credentials(){return {clientId:'laboratorio',clientSecret:'laboratorio'};}
  protected override transport(_url:string,_init:RequestInit):Promise<Response>{
    this.calls++;
    const reply=this.replies.shift();
    if(!reply)return Promise.reject(new Error('Unexpected lab request'));
    return Promise.resolve(response(reply));
  }
  protected override emitEvidence(row:EvidenceTrace){this.rows.push(row);}
}
async function rejected(run:()=>Promise<unknown>,status:number,invalid=false){
  try{await run();return false;}
  catch(e){return e instanceof LogisticsHttpError&&e.status===status&&(!invalid||e.invalidCode);}
}
export async function runLogisticsEvidenceLab(){
  const scenarios:{scenario:string;passed:boolean;description:string;records:EvidenceTrace[]}[]=[];
  async function run(scenario:string,description:string,replies:Reply[],check:(c:LabClient)=>Promise<boolean>){
    const client=new LabClient(replies);
    let passed=false;
    try{passed=await check(client);}catch{/* A failed assertion must not look like success. */}
    scenarios.push({scenario,passed,description,records:client.rows});
  }
  await run('401','Token rejeitado, nova autenticação e nova tentativa da consulta.',
    [token('lab-1'),{status:401},token('lab-2'),{status:200,body:{id:order}}],
    async c=>{const details=await c.details(order);return details.id===order&&c.calls===4&&
      c.rows.some(r=>r.httpStatus===401&&r.decision==='TOKEN_REFRESH')&&
      c.rows.filter(r=>r.endpoint==='/authentication/v1.0/oauth/token'&&r.httpStatus===200).length===2;});
  await run('409','Conflito remoto simulado na atribuição: o cliente não repete o POST automaticamente.',
    [token('lab'),{status:409}],async c=>await rejected(()=>c.action(order,'assignDriver',{workerName:'Teste',workerPhone:'00000000000',workerVehicleType:'MOTORCYCLE'}),409)&&c.calls===2);
  await run('422','Código inválido explícito é identificado e a operação não é reenviada automaticamente.',
    [token('lab'),{status:422,body:{message:'Invalid delivery code'}}],
    async c=>await rejected(()=>c.action(order,'verifyDeliveryCode',{code:'0000'}),422,true)&&c.calls===2&&c.rows.some(r=>r.decision==='INVALID_CODE'));
  await run('429','Retry-After de 120 segundos: tentativa seguinte bloqueada localmente, sem nova requisição.',
    [token('lab'),{status:429,headers:{'Retry-After':'120'}}],async c=>{
      const first=await rejected(()=>c.action(order,'dispatch'),429);
      const second=await rejected(()=>c.action(order,'dispatch'),429);
      return first&&second&&c.calls===2&&c.rows.some(r=>r.httpStatus===429&&r.retryMs===120000)&&
        c.rows.some(r=>r.decision==='RATE_LIMIT_WAIT'&&r.httpStatus===undefined);
    });
  return {origin:'SIMULACAO_ISOLADA' as const,generatedAt:new Date().toISOString(),scenarios};
}
