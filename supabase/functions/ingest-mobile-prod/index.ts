import { createCollector } from '../ingest-mobile/collector.ts';

Deno.serve(createCollector('production', name => Deno.env.get(name)));
