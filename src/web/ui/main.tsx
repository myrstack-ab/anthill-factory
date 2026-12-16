import { createRoot } from 'react-dom/client';
import { App } from './app.js';
import { fetchOverview } from './client.js';

const base = document.querySelector('meta[name="factory-api"]')?.getAttribute('content') ?? 'api/v1';
const load = (): ReturnType<typeof fetchOverview> => fetchOverview(base);
createRoot(document.getElementById('root')!).render(<App load={load} />);
