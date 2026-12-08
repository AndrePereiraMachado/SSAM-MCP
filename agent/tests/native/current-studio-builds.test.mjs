import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { studioBuildPlan, coverageMatrix } from '../../scripts/studio-build-plan.mjs';
test('current Studio builds require their own references and retain unproven live status', t => {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'current-studios-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 for(const [lane,version,entry] of [['odc','1.7.35.11210','ODCStudio'],['o11','11.55.100.65504','ServiceStudio']]) {
  const dir=path.join(root,lane);fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir,entry+'.dll'),'fixture');
  fs.writeFileSync(path.join(dir,entry+'.runtimeconfig.json'),JSON.stringify({runtimeOptions:{tfm:'net10.0'}}));
  const plan=studioBuildPlan({lane,version,dir},root,'v109');
  assert.equal(plan.version,version);assert.equal(plan.targetFramework,'net10.0');
  assert.ok(plan.projects.every(p=>p.version===version)); assert.ok(plan.projects[0].properties.some(x=>x.endsWith(dir)));
  const row=coverageMatrix().find(r=>r.lane===lane&&r.version===version.split('.').slice(0,3).join('.'));
  assert.equal(row.live,'not-tested');assert.equal(row.build,'not-tested');
 }
});
