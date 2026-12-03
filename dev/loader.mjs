// Node module hook: lets src/index.js `import { DurableObject } from 'cloudflare:workers'` run under Node.
const SHIM = 'export class DurableObject { constructor(ctx, env){ this.ctx = ctx; this.env = env; } }';

export async function resolve(specifier, context, next){
  if (specifier === 'cloudflare:workers'){
    return { url: 'data:text/javascript,' + encodeURIComponent(SHIM), shortCircuit: true };
  }
  return next(specifier, context);
}
