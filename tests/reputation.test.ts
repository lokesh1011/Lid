import { describe, expect, it } from 'vitest';
import {
  computeParticipantReputation,
  type PrincipalRatingRecord,
  type ReputationMetricsInput,
} from 'lid-protocol';

function reputation(overrides: Partial<ReputationMetricsInput> = {}) {
  return computeParticipantReputation({
    participantId: 'worker',
    completedTasks: 0,
    totalEarnedMinor: 0,
    verifiedSubmissions: 0,
    rejectedSubmissions: 0,
    expiredClaims: 0,
    injectionIncidents: 0,
    disputesUpheld: 0,
    ratings: [],
    ...overrides,
  });
}

function rating(stars: number): PrincipalRatingRecord {
  return {
    id: 'rating', taskId: 'task', orgId: 'org', roleSlug: null,
    principalId: 'principal', participantId: 'worker', rating: stars,
    comment: '', createdAt: '2026-01-01T00:00:00Z',
  };
}

describe('participant trust score', () => {
  it('starts at 50 without a submission or rating history', () => {
    expect(reputation()).toMatchObject({
      trustScore: 50, tier: 'NEW', gatePassRatePct: null, averageRating: null,
    });
  });

  // Out of 15 submissions, each verified submission contributes one point.
  it.each([
    { completedTasks: 0, verified: 4, disputes: 1, expired: 0, score: 34, tier: 'FLAGGED' },
    { completedTasks: 0, verified: 5, disputes: 1, expired: 0, score: 35, tier: 'NEW' },
    { completedTasks: 1, verified: 1, disputes: 0, expired: 1, score: 54, tier: 'NEW' },
    { completedTasks: 1, verified: 2, disputes: 0, expired: 1, score: 55, tier: 'VERIFIED' },
    { completedTasks: 2, verified: 13, disputes: 0, expired: 0, score: 79, tier: 'VERIFIED' },
    { completedTasks: 2, verified: 14, disputes: 0, expired: 0, score: 80, tier: 'TRUSTED' },
  ])('assigns $tier at $score points', ({ completedTasks, verified, disputes, expired, score, tier }) => {
    expect(reputation({
      completedTasks, verifiedSubmissions: verified, rejectedSubmissions: 15 - verified,
      disputesUpheld: disputes, expiredClaims: expired,
    })).toMatchObject({ trustScore: score, tier });
  });

  it('allows a highly rated participant to reach trusted with one completed task', () => {
    const input = { completedTasks: 1, ratings: [rating(5)] };
    expect(reputation({ ...input, verifiedSubmissions: 1, rejectedSubmissions: 14 }))
      .toMatchObject({ trustScore: 74, tier: 'VERIFIED' });
    expect(reputation({ ...input, verifiedSubmissions: 2, rejectedSubmissions: 13 }))
      .toMatchObject({ trustScore: 75, tier: 'TRUSTED' });
  });

  it('caps expired claim penalties and floors repeated dispute losses at zero', () => {
    expect(reputation({ expiredClaims: 10 }).trustScore).toBe(35);
    expect(reputation({ disputesUpheld: 10 }).trustScore).toBe(0);
  });

  it('applies the incident penalty before clamping and flags even a high scorer', () => {
    const input = { completedTasks: 20, verifiedSubmissions: 20, ratings: [rating(5)] };
    expect(reputation(input)).toMatchObject({ trustScore: 100, tier: 'TRUSTED' });
    expect(reputation({ ...input, injectionIncidents: 1 }))
      .toMatchObject({ trustScore: 70, tier: 'FLAGGED' });
  });
});
