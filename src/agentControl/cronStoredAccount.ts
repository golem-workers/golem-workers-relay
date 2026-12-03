import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

const binding = z.object({
  provider:z.string().min(1), profileId:z.string().min(1), authorizationId:z.string().regex(/^[a-f0-9]{64}$/),
});
const row = z.object({
  id:z.string().min(1), enabled:z.boolean(), inferenceBinding:binding.optional(),
  payload:z.object({kind:z.string(),model:z.string().optional()}),
});
/** Scheduler-private read only. No prompts, secrets, or authorization fingerprints go to logs. */
export function readBoundCronIds(databasePath:string, storeKey:string, source:{provider:string;profileId:string;authorizationId:string}) {
  binding.parse(source);
  const db=new DatabaseSync(databasePath,{readOnly:true});
  try {
    db.exec("PRAGMA query_only=ON");
    const result:{id:string;enabled:boolean;model?:string}[]=[];
    for(const entry of db.prepare("SELECT job_id, job_json FROM cron_jobs WHERE store_key=? ORDER BY job_id").iterate(storeKey)){
      if(typeof entry.job_json!=="string") throw Error("Unreadable scheduler record");
      const j=row.parse(JSON.parse(entry.job_json));
      if(j.id!==entry.job_id) throw Error("Scheduler identity mismatch");
      if(j.inferenceBinding?.provider===source.provider && j.inferenceBinding.profileId===source.profileId &&
        j.inferenceBinding.authorizationId===source.authorizationId)
        result.push({id:j.id,enabled:j.enabled,...(j.payload.model?{model:j.payload.model}:{})});
    }
    return result;
  } finally {db.close();}
}
