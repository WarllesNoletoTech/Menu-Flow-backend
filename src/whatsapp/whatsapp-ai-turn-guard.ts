/** Fences conversation writes by the persistent worker turn, not an in-memory lock. */
export class AiTurnSupersededError extends Error {
 constructor(){super('AI turn no longer owns this conversation');this.name='AiTurnSupersededError';}
}

export type AiTurnGuard = {
 aiTurnOwner?:string;
 aiTurnExpiresAt?:Date;
 aiStateRevision?:number;
 automationRevision?:number;
 aiAssertActive?:()=>Promise<void>;
 aiAssertCheckoutActive?:()=>Promise<void>;
};

export function guardedAiTurn(c:AiTurnGuard):boolean{return typeof c.aiTurnOwner==='string'&&c.aiTurnOwner.length>0;}

/** Zero also matches old documents, allowing an additive schema rollout. */
export function aiTurnWriteFilter(c:AiTurnGuard,revision=false):Record<string,unknown>{
 if(!guardedAiTurn(c))return {};
 const automation=Number.isSafeInteger(c.automationRevision)&&c.automationRevision!>=0?c.automationRevision!:0;
 const state=Number.isSafeInteger(c.aiStateRevision)&&c.aiStateRevision!>=0?c.aiStateRevision!:0;
 return {aiTurnOwner:c.aiTurnOwner,aiTurnExpiresAt:{$gt:new Date()},automationRevision:automation===0?{$in:[0,null]}:automation,...(revision?{aiStateRevision:state===0?{$in:[0,null]}:state}:{})};
}

export async function assertActiveAiTurn(c:AiTurnGuard):Promise<void>{
 if(c.aiAssertActive){await c.aiAssertActive();return;}
 if(guardedAiTurn(c)&&(!c.aiTurnExpiresAt||new Date(c.aiTurnExpiresAt).getTime()<=Date.now()))throw new AiTurnSupersededError();
}

export async function assertCheckoutActiveAiTurn(c:AiTurnGuard):Promise<void>{
 if(c.aiAssertCheckoutActive){await c.aiAssertCheckoutActive();return;}
 await assertActiveAiTurn(c);
}

export function aiRevisionUpdate(c:AiTurnGuard):Record<string,unknown>{return guardedAiTurn(c)?{$inc:{aiStateRevision:1}}:{};}

export function acceptAiWrite(c:AiTurnGuard,result:{matchedCount?:number;modifiedCount?:number}):void{
 if(!guardedAiTurn(c))return;
 if(!result.matchedCount&&!result.modifiedCount)throw new AiTurnSupersededError();
 c.aiStateRevision=(Number.isSafeInteger(c.aiStateRevision)?c.aiStateRevision!:0)+1;
}

export const isAiTurnSuperseded=(error:unknown):boolean=>error instanceof Error&&error.name==='AiTurnSupersededError';
