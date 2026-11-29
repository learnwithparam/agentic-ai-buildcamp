-- A dose reads the same with or without a space. The labels write both "40mg" and "40 mg", and
-- Postgres keeps "40mg" as one word but "2.5mg" and "40 mg" as two, so a question that said
-- "50 mg" never matched a section that said "50mg" (issue #125). label_terms puts a space between
-- a number and its unit before the words are read, and the stored terms, the word count and the
-- question all go through it, so both sides always split the same way.
CREATE FUNCTION label_terms(words text) RETURNS tsvector
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN to_tsvector('english', regexp_replace(words, '(\d)(mg|mcg|g|kg|ml|l|meq|mmol)\M', '\1 \2', 'gi'));

DROP INDEX label_chunks_terms;
ALTER TABLE label_chunks DROP COLUMN terms;
ALTER TABLE label_chunks ADD COLUMN terms tsvector
  GENERATED ALWAYS AS (label_terms(path || ' ' || title || ' ' || text)) STORED;
UPDATE label_chunks SET term_count = (SELECT coalesce(sum(array_length(positions, 1)), 0) FROM unnest(terms));
CREATE INDEX label_chunks_terms ON label_chunks USING gin (terms);
