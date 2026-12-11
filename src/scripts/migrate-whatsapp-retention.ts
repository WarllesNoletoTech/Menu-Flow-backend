import { assertSafeMongoUri } from '../common/mongo-uri-security';
import { connect, connection } from 'mongoose';
import { expirableMessageStatuses, messageRetention } from '../whatsapp/whatsapp-queue';

/** Dry-run by default. This command never creates messages, calls providers or modifies orders. */
async function main() {
  const uri=process.env.MONGODB_URI;
  if(!uri)throw new Error('Configure MONGODB_URI para a base que será revisada.');
  const apply=process.argv.includes('--apply');
  await connect(assertSafeMongoUri(uri),{serverSelectionTimeoutMS:10_000});
  const messages=connection.collection('whatsappmessages');
  const indexes=await messages.indexes();
  const legacy=indexes.filter(index=>index.key.createdAt===1&&Object.keys(index.key).length===1&&typeof index.expireAfterSeconds==='number');
  if(legacy.some(index=>index.expireAfterSeconds!==30*24*60*60))throw new Error('TTL createdAt diferente do legado conhecido; revise o índice manualmente antes de continuar.');
  const replacement=indexes.find(index=>index.name==='whatsapp_completed_retention');
  if(replacement&&(replacement.key.retentionExpiresAt!==1||Object.keys(replacement.key).length!==1||replacement.expireAfterSeconds!==0))throw new Error('O índice whatsapp_completed_retention já existe com outra definição; nenhuma alteração aplicada.');
  const terminal={status:{$in:expirableMessageStatuses},batchedInto:{$exists:false},retentionExpiresAt:{$exists:false}};
  const protectedRows={status:{$nin:expirableMessageStatuses},retentionExpiresAt:{$exists:true}};
  const [pendingToPreserve,terminalToBackfill,incorrectlyExpiring,groupedRetained]=await Promise.all([
    messages.countDocuments({status:{$nin:expirableMessageStatuses}}),
    messages.countDocuments(terminal),
    messages.countDocuments(protectedRows),
    messages.countDocuments({batchedInto:{$exists:true},retentionExpiresAt:{$exists:false}}),
  ]);
  const report={mode:apply?'apply':'dry-run',collection:'whatsappmessages',legacyIndexes:legacy.map(index=>index.name),replacementExists:!!replacement,pendingToPreserve,terminalToBackfill,incorrectlyExpiring,groupedRetained,removedIndexes:[] as string[],updatedTerminal:0,protected:0};
  if(apply){
    // Create the independent replacement first. Do not use syncIndexes(), which could drop unrelated indexes.
    await messages.createIndex({retentionExpiresAt:1},{name:'whatsapp_completed_retention',expireAfterSeconds:0});
    const cleared=await messages.updateMany(protectedRows,{$unset:{retentionExpiresAt:1}});
    report.protected=cleared.modifiedCount;
    for(const index of legacy){await messages.dropIndex(index.name!);report.removedIndexes.push(index.name!);}
    // Give historical successful rows a full 30-day review window after migration.
    const updated=await messages.updateMany(terminal,{$set:messageRetention('received')});
    report.updatedTerminal=updated.modifiedCount;
  }
  console.log(JSON.stringify(report,null,2));
}
void main().catch(error=>{console.error(error instanceof Error?error.message:'Migração interrompida.');process.exitCode=1;}).finally(()=>connection.close());
