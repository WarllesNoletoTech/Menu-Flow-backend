import { BadRequestException } from '@nestjs/common';

// Verify the original byte stream once in the controller, then persist each
// member separately. A failed batch can be replayed against the unique index.
//
// Every member is attempted even when an earlier one fails, so a single
// malformed or conflicting event can no longer keep the valid events that
// follow it in the same delivery from being persisted. The first failure is
// still reported at the end, so the provider keeps retrying the whole batch
// (already stored members are ignored by the unique index).
export async function consumeEnvelope(body:unknown,accept:(item:unknown)=>Promise<unknown>){
  const events=Array.isArray(body)?body:(body as {events?:unknown}|null)?.events;
  if(events===undefined)return accept(body);
  if(!Array.isArray(events)||!events.length)throw new BadRequestException();
  const merchantIds=new Set<string>();
  let presence=false;
  let failed=false;
  let failure:unknown;
  for(const event of events){
    try{
      const result=await accept(event);
      if(result&&typeof result==='object'&&'merchantIds' in result&&Array.isArray(result.merchantIds)){
        presence=true;
        for(const id of result.merchantIds)if(typeof id==='string')merchantIds.add(id);
      }
    }catch(error){
      if(!failed){failed=true;failure=error;}
    }
  }
  if(failed)throw failure;
  if(presence)return {merchantIds:[...merchantIds]};
}
