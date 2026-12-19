import { createRoot } from 'react-dom/client';
import { Root } from './app.js';
import { fetchOverview, fetchTask } from './client.js';

const base = document.querySelector('meta[name="factory-api"]')?.getAttribute('content') ?? 'api/v1';
const load = (): ReturnType<typeof fetchOverview> => fetchOverview(base);
const loadTask = (id: string): ReturnType<typeof fetchTask> => fetchTask(base, id);
createRoot(document.getElementById('root')!).render(<Root load={load} loadTask={loadTask} />);
