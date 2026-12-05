// Tag note counts must start from note_tags. Without the explicit CROSS JOIN
// SQLite starts from notes(user_id) and rescans every note once per tag, which
// turns a personal tag list into hundreds of thousands of D1 row reads.
export const TAG_SELECT = `t.id, t.name, t.color, t.created_at,
  (SELECT COUNT(*) FROM note_tags nt INDEXED BY idx_note_tags_tag
     CROSS JOIN notes n INDEXED BY idx_notes_user_id
    WHERE nt.tag_id = t.id AND n.id = nt.note_id
      AND n.user_id = t.user_id
      AND n.deleted_at IS NULL AND n.is_archived = 0) AS note_count`
