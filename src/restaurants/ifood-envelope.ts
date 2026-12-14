import { BadRequestException } from '@nestjs/common';

// Verify the original byte stream once in the controller, then persist each
// member separately. A failed batch can be replayed against the unique index.
export async function consumeEnvelope(body:unknown,accept:(item:unknown)=>Promise<unknown>){
  const events=Array.isArray(body)?body:(body as {events?:unknown}|null)?.events;
  if(events===undefined)return accept(body);
  if(!Array.isArray(events)||!events.length)throw new BadRequestException();
  for(const event of events)await accept(event);
}
