import type { APIRoute } from 'astro';
import { timingFiles } from '../../../utils/music-timings';

export function getStaticPaths() {
  return Array.from(timingFiles.keys(), (key) => ({ params: { key } }));
}

export const GET: APIRoute = ({ params }) => {
  const content = timingFiles.get(params.key!);
  if (!content) return new Response(null, { status: 404 });
  return new Response(content, { headers: { 'Content-Type': 'application/json' } });
};
