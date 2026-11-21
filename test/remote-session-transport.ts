import assert from 'assert';
import { EventEmitter } from 'events';
import { SSHService } from '../src/main/services/ssh.service';
const service:any=Object.create(SSHService.prototype);
const config:any={host:'fixture',username:'u',port:22};
let command='';let response='[]';
service.getConnection=async()=>({exec(cmd:string,callback:any){command=cmd;const stream:any=new EventEmitter();stream.stderr=new EventEmitter();stream.setEncoding=()=>{};stream.stderr.setEncoding=()=>{};stream.close=()=>{};callback(null,stream);queueMicrotask(()=>{stream.emit('data',response);stream.emit('close',0);});}});
async function main(){
 response='Login incorrect\nlogin: ';await assert.rejects(service.execDiscoveryCommand('test',config,'python3'),/interactive login prompt/);
 await assert.rejects(service.fetchRemoteCodexTranscript('test',config,'id; touch /tmp/no'),/Invalid Codex thread ID/);
 response='fixture history';assert.equal(await service.fetchRemoteCodexTranscript('test',config,'native-id-123'),'fixture history');assert(command.includes("'native-id-123'"));assert(command.includes('exceeds the 8 MB limit'));
 service.sshTranscriptCache=new Map();service.SSH_CACHE_TTL=1000;service.execWithRetry=async(_id:any,_config:any,cmd:string)=>{command=cmd;return 'fixture';};
 await service.fetchRemoteTranscript('test',config,'native-id-123',"/repo/$(touch nope)' quote");assert(command.includes('"$HOME"/'));assert(command.includes("'\\''"));assert.equal(service.sshTranscriptCache.size,1);
 await service.fetchRemoteTranscript('test',{...config,port:2222},'native-id-123','/repo');assert.equal(service.sshTranscriptCache.size,2);
 console.log('Remote transport: login-prompt error, ID validation, safe quoting, scoped caches and full-history bound passed.');
}
main().catch(error=>{console.error(error);process.exitCode=1;});
