import { BadRequestException } from '@nestjs/common';

// Verify the original byte stream once in the controller, then persist each
// member separately. A failed batch can be replayed against the unique index.
export async function consumeEnvelope(body:unknown,accept:(item:unknown)=>Promise<unknown>){
  const events=Array.isArray(body)?body:(body as {events?:unknown}|null)?.events;
  if(events===undefined)return accept(body);
  if(!Array.isArray(events)||!events.length)throw new BadRequestException();
  const merchantIds=new Set<string>();
  let presence=false;
  for(const event of events){
    const result=await accept(event);
    if(result&&typeof result==='object'&&'merchantIds' in result&&Array.isArray(result.merchantIds)){
      presence=true;
      for(const id of result.merchantIds)if(typeof id==='string')merchantIds.add(id);
    }
  }
  if(presence)return {merchantIds:[...merchantIds]};
}
