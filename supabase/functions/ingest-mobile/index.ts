import { createCollector } from './collector.ts';

Deno.serve(createCollector('development', name => Deno.env.get(name)));
