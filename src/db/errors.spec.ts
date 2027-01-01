import { violatesForeignKey, violatesUnique } from './errors.js';

describe('PostgreSQL constraint errors', () => {
  it('recognizes pg unique violations wrapped by Drizzle', () => {
    const cause = Object.assign(new Error('duplicate key'), {
      code: '23505',
      constraint: 'users_email_unique',
    });
    const error = new Error('Failed query', { cause });

    expect(violatesUnique(error, 'users_email_unique')).toBe(true);
    expect(violatesUnique(error, 'users_id_unique')).toBe(false);
    expect(violatesForeignKey(error, 'users_email_unique')).toBe(false);
  });

  it('recognizes pg foreign key violations', () => {
    const error = {
      code: '23503',
      constraint: 'submissions_requester_id_users_id_fk',
    };

    expect(
      violatesForeignKey(error, 'submissions_requester_id_users_id_fk'),
    ).toBe(true);
    expect(violatesUnique(error, 'submissions_requester_id_users_id_fk')).toBe(
      false,
    );
  });

  it('ignores errors without the matching PostgreSQL metadata', () => {
    for (const error of [null, undefined, 'error', new Error('unavailable')]) {
      expect(violatesUnique(error, 'users_email_unique')).toBe(false);
      expect(violatesForeignKey(error, 'users_email_unique')).toBe(false);
    }
  });
});
