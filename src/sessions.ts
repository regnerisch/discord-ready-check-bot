import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type SessionDraft = {
  gameId: string | null;
  gameName: string;
  heroUrl: string | null;
  organizerId: string;
  startsAt: number;
  playerLimit: number | null;
};

export type Session = SessionDraft & { id: number };
export type AttendanceStatus = 'going' | 'late' | 'maybe';
export type AttendanceAction = AttendanceStatus | 'leave';
export type Attendance = { userId: string; status: AttendanceStatus };

export class Sessions {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
    `);
    try {
      this.db.exec(`
        BEGIN IMMEDIATE;

        CREATE TABLE IF NOT EXISTS sessions (
          id INTEGER PRIMARY KEY,
          gameId TEXT NOT NULL,
          gameName TEXT NOT NULL,
          heroUrl TEXT,
          organizerId TEXT NOT NULL,
          startsAt INTEGER NOT NULL,
          playerLimit INTEGER CHECK (playerLimit >= 2)
        ) STRICT;

        CREATE TABLE IF NOT EXISTS attendance (
          sessionId INTEGER NOT NULL REFERENCES sessions(id),
          userId TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('going', 'late', 'maybe')),
          PRIMARY KEY (sessionId, userId)
        ) STRICT;
      `);
      const columns = this.db.prepare('PRAGMA table_info(sessions)').all();
      if (!columns.some((column) => column.name === 'heroUrl')) {
        this.db.exec('ALTER TABLE sessions ADD COLUMN heroUrl TEXT');
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  create(draft: SessionDraft): Session {
    return this.transaction(() => {
      const inserted = this.db.prepare(`
        INSERT INTO sessions (gameId, gameName, heroUrl, organizerId, startsAt, playerLimit)
        VALUES (COALESCE(?, ''), ?, ?, ?, ?, ?)
      `).run(draft.gameId, draft.gameName, draft.heroUrl, draft.organizerId, draft.startsAt, draft.playerLimit);
      const id = Number(inserted.lastInsertRowid);
      this.db.prepare(`INSERT INTO attendance (sessionId, userId, status) VALUES (?, ?, 'going')`).run(id, draft.organizerId);
      return { id, ...draft };
    });
  }

  get(id: number): Session | undefined {
    const session = this.db.prepare(`
      SELECT id, NULLIF(gameId, '') AS gameId, gameName, heroUrl, organizerId, startsAt, playerLimit
      FROM sessions WHERE id = ?
    `).get(id) as Session | undefined;
    return session && { ...session };
  }

  attendance(id: number): Attendance[] {
    const attendance = this.db.prepare(`
      SELECT userId, status FROM attendance WHERE sessionId = ? ORDER BY userId
    `).all(id) as Attendance[];
    return attendance.map((response) => ({ ...response }));
  }

  changeAttendance(id: number, userId: string, action: AttendanceAction, now: number) {
    return this.transaction(() => this.applyAttendanceChange(id, userId, action, now));
  }

  close(): void {
    this.db.close();
  }

  private transaction<Result>(apply: () => Result): Result {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = apply();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private applyAttendanceChange(id: number, userId: string, action: AttendanceAction, now: number) {
    const session = this.get(id);
    if (!session) return 'missing';
    if (session.startsAt <= now) return 'closed';

    if (action === 'leave') {
      this.db.prepare('DELETE FROM attendance WHERE sessionId = ? AND userId = ?').run(id, userId);
      return { session };
    }

    if (session.playerLimit !== null && action !== 'maybe') {
      const occupied = this.db.prepare(`
        SELECT COUNT(*) AS count FROM attendance
        WHERE sessionId = ? AND userId != ? AND status IN ('going', 'late')
      `).get(id, userId) as { count: number };
      if (occupied.count >= session.playerLimit) return 'full';
    }

    this.db.prepare(`
      INSERT INTO attendance (sessionId, userId, status) VALUES (?, ?, ?)
      ON CONFLICT (sessionId, userId) DO UPDATE SET status = excluded.status
    `).run(id, userId, action);
    return { session };
  }
}
