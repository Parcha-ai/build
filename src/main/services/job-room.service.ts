import { v4 as uuid } from 'uuid';
import { EventEmitter } from 'events';
import { CachedStore } from '../cached-store';
import type { JobRoomEntry, JobRoomEntryType, ManagedJobRoom } from '../../shared/types';

const store = new CachedStore({ name: 'build-managed-jobs' });

class JobRoomService extends EventEmitter {
  get(rootSessionId: string): ManagedJobRoom | null {
    return (store.get(`rooms.${rootSessionId}`) as ManagedJobRoom | undefined) || null;
  }

  create(rootSessionId: string, title: string, objective = ''): ManagedJobRoom {
    const existing = this.get(rootSessionId);
    if (existing) return existing;
    const now = new Date().toISOString();
    const room: ManagedJobRoom = {
      id: uuid(),
      rootSessionId,
      title: title.trim() || 'Managed work',
      objective: objective.trim(),
      entries: [],
      createdAt: now,
      updatedAt: now,
    };
    store.set(`rooms.${rootSessionId}`, room);
    this.emit('changed', room);
    return room;
  }

  update(rootSessionId: string, updates: Pick<Partial<ManagedJobRoom>, 'title' | 'objective'>): ManagedJobRoom {
    const current = this.get(rootSessionId) || this.create(rootSessionId, updates.title || 'Managed work');
    const room: ManagedJobRoom = {
      ...current,
      ...(typeof updates.title === 'string' ? { title: updates.title.trim() } : {}),
      ...(typeof updates.objective === 'string' ? { objective: updates.objective.trim() } : {}),
      updatedAt: new Date().toISOString(),
    };
    store.set(`rooms.${rootSessionId}`, room);
    this.emit('changed', room);
    return room;
  }

  post(rootSessionId: string, input: {
    authorAgentId: string;
    authorLabel: string;
    type: JobRoomEntryType;
    body: string;
    addressedTo?: string[];
    relatedEntryId?: string;
  }): ManagedJobRoom {
    const current = this.get(rootSessionId) || this.create(rootSessionId, 'Managed work');
    const body = input.body.trim();
    if (!body) throw new Error('Job Room entries cannot be empty');
    const entry: JobRoomEntry = {
      id: uuid(),
      jobId: current.id,
      authorAgentId: input.authorAgentId,
      authorLabel: input.authorLabel.trim() || 'Agent',
      type: input.type,
      body,
      addressedTo: input.addressedTo?.filter(Boolean),
      relatedEntryId: input.relatedEntryId,
      createdAt: new Date().toISOString(),
    };
    const room = {
      ...current,
      entries: [...current.entries, entry],
      updatedAt: entry.createdAt,
    };
    store.set(`rooms.${rootSessionId}`, room);
    this.emit('changed', room);
    return room;
  }
}

export const jobRoomService = new JobRoomService();
