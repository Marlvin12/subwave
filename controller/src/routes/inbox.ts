// NX101 — public listener inbox.
// The two-way channel from the player: dedications, answers to the Question of
// the Day, and messages to the booth. Song requests still go to /request.
import express from 'express';
import { submit, currentQuestion, pendingCount } from '../broadcast/listener-desk.js';
import { programList } from '../broadcast/programs.js';

export const router = express.Router();

// GET /program-grid — the live appointment-program list (so the player never
// drifts from code). (/schedule is taken by subwave's daypart-shows endpoint.)
router.get('/program-grid', (_req, res) => {
  try { res.json({ programs: programList() }); }
  catch (e: any) { res.status(500).json({ error: e.message }); }
});

// POST /inbox { kind: 'dedication'|'reply'|'dm', text, name?, place? }
router.post('/inbox', async (req, res) => {
  try {
    const r = await submit(req.body || {});
    res.status(r.ok ? 202 : 400).json(r);
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /question — the live Question of the Day (for the player to show).
router.get('/question', async (_req, res) => {
  try {
    res.json({ question: await currentQuestion(), pending: await pendingCount() });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});
