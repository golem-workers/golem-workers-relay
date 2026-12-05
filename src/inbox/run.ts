import { withInboxModelBridge } from "./modelBridge.js";
// Fixed one-shot runner. No primary Gateway, session history, host tools, Docker socket or
// owner home is mounted. Only a one-request inference socket enters the container.
import { spawn } from "node:child_process";
import { z } from "zod";
const entry = `
import fs from 'node:fs';

const model=process.env.INBOX_MODEL;
const http=await import('node:http');
const local=http.createServer((req,res)=>{
 if(req.method!=='POST'||req.url!=='/v1/chat/completions'){res.writeHead(404).end();return;}
 const upstream=http.request({socketPath:'/run/inbox.sock',path:req.url,method:'POST',headers:{'content-type':'application/json'}},r=>{res.writeHead(r.statusCode,{'content-type':r.headers['content-type']||'application/json'});r.pipe(res);});
 upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});req.pipe(upstream);
});
await new Promise(ok=>local.listen(0,'127.0.0.1',ok));
const baseUrl='http://127.0.0.1:'+local.address().port+'/v1';
fs.mkdirSync('/tmp/inbox/workspace',{recursive:true,mode:0o700});
fs.writeFileSync('/tmp/inbox/config.json',JSON.stringify({agents:{defaults:{model:{primary:'openrouter/'+model},workspace:'/tmp/inbox/workspace',skipBootstrap:true}},tools:{deny:['*']},models:{providers:{openrouter:{baseUrl,apiKey:'local-inference-only',api:'openai-completions',models:[{id:model,name:model}]}}}}),{mode:0o600});
const {spawn}=await import('node:child_process');
const p=spawn('/usr/local/bin/openclaw',['agent','--local','--agent','main','--message-file','-','--json','--timeout','90'],{stdio:['pipe','pipe','ignore'],env:{...process.env,OPENCLAW_CONFIG_PATH:'/tmp/inbox/config.json',OPENCLAW_STATE_DIR:'/tmp/inbox/state'}});
p.stdin.on('error',()=>{});p.stdin.end('Incoming integration message:\\n'+fs.readFileSync(0,'utf8'));
let outputBytes=0;const bufs=[];for await(const b of p.stdout){outputBytes+=b.length;if(outputBytes>1048576)process.exit(3);bufs.push(b);}
const code=p.exitCode??await new Promise(ok=>p.once('close',ok));local.close();local.closeAllConnections();
if(code!==0) process.exit(3);
const obj=JSON.parse(Buffer.concat(bufs).toString('utf8')); const output=obj.result??obj;
if((obj.status && obj.status!=='ok')||output.meta?.aborted||!Array.isArray(output.payloads)||output.payloads.some(p=>p.isError)) process.exit(4);
const answer=output.payloads.map(p=>typeof p.text==='string'?p.text:'').filter(Boolean).join('\\n');
if(!answer.trim()||Buffer.byteLength(answer)>65536) process.exit(5);
process.stdout.write(JSON.stringify({answer}));
`;
export function inboxImage() {
  const image = process.env.GOLEM_INBOX_IMAGE_ID ?? "";
  if (!/^sha256:[0-9a-f]{64}$/.test(image))
    throw Error("INBOX_RUNTIME_UNAVAILABLE");
  return image;
}
export async function runInbox(
  text: string,
  post: typeof fetch = fetch,
): Promise<string> {
  const image = inboxImage();
  const model = process.env.GOLEM_INBOX_MODEL ?? "";
  if (!/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._:-]+$/.test(model) || model.length > 160)
    throw Error("INBOX_MODEL_UNAVAILABLE");
  return withInboxModelBridge(
    model,
    async (socket) => {
      const p = spawn(
        "/usr/bin/docker",
        [
          "run",
          "--rm",
          "--pull=never",
          "--init",
          "--interactive",
          "--read-only",
          "--cap-drop=ALL",
          "--security-opt=no-new-privileges",
          "--user=65532:65532",
          "--pids-limit=96",
          "--memory=2048m",
          "--cpus=1",
          "--log-driver=none",
          "--network=none",
          "--tmpfs=/tmp:rw,nosuid,nodev,size=1024m,mode=1777",
          "--env=HOME=/tmp/inbox",
          "--env=OPENCLAW_NO_BANNER=1",
          "--env=INBOX_MODEL=" + model,
          "--mount=type=bind,source=" +
            socket +
            ",target=/run/inbox.sock,readonly",
          "--entrypoint=/usr/bin/timeout",
          image,
          "--kill-after=3",
          "106",
          "node",
          "--input-type=module",
          "-e",
          entry,
        ],
        { stdio: ["pipe", "pipe", "ignore"], timeout: 115000 },
      );
      const data: Buffer[] = [];
      let bytes = 0;
      return new Promise<string>((resolve, reject) => {
        p.on("error", () => reject(Error("INBOX_EXECUTION_UNKNOWN")));
        p.stdout.on("data", (b: Buffer) => {
          bytes += b.length;
          if (bytes > 160000) {
            p.kill();
            return;
          }
          data.push(b);
        });
        p.stdin.on("error", () => {});
        p.stdin.end(text);
        p.on("close", (code) => {
          try {
            if (code !== 0 || bytes > 160000) throw Error();
            resolve(
              z
                .object({
                  answer: z
                    .string()
                    .min(1)
                    .refine((v) => Buffer.byteLength(v) <= 65536),
                })
                .strict()
                .parse(JSON.parse(Buffer.concat(data).toString())).answer,
            );
          } catch {
            reject(Error("INBOX_EXECUTION_UNKNOWN"));
          }
        });
      });
    },
    post,
  );
}
