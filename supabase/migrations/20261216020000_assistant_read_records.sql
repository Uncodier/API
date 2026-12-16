BEGIN;
-- Resolve the vector type at install time, and its operators at call time,
-- whether pgvector is installed in public or extensions.
SET LOCAL search_path = public, extensions, pg_temp;

CREATE FUNCTION public.assistant_read_records(
  p_site_id uuid,
  p_category_id uuid,
  p_category_name text,
  p_record_id uuid,
  p_status text,
  p_title text,
  p_data_filter jsonb,
  p_query_embedding vector(1536),
  p_limit int,
  p_offset int
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  category_filter uuid;
  category_name_key text;
  candidates jsonb;
BEGIN
  IF p_site_id IS NULL THEN
    RAISE EXCEPTION 'site_id is required' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_offset IS NULL OR p_offset < 0 THEN
    RAISE EXCEPTION 'limit must be 1..100 and offset must be nonnegative' USING ERRCODE = '22023';
  END IF;
  IF p_category_id IS NOT NULL AND p_category_name IS NOT NULL THEN
    RAISE EXCEPTION 'Provide category_id or category_name, not both' USING ERRCODE = '22023';
  END IF;
  IF p_data_filter IS NOT NULL AND jsonb_typeof(p_data_filter) <> 'object' THEN
    RAISE EXCEPTION 'data_filter must be a JSON object' USING ERRCODE = '22023';
  END IF;
  -- PostgreSQL does not retain type modifiers on function arguments.
  IF p_query_embedding IS NOT NULL AND vector_dims(p_query_embedding) <> 1536 THEN
    RAISE EXCEPTION 'query_embedding must have 1536 dimensions' USING ERRCODE = '22023';
  END IF;

  IF p_category_name IS NOT NULL THEN
    category_name_key := lower(regexp_replace(p_category_name, '^[[:space:]]+|[[:space:]]+$', '', 'g'));
    SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) INTO candidates
    FROM (
      SELECT id, name, parent_category_id FROM public.record_categories
      WHERE site_id = p_site_id AND lower(name) = category_name_key
      ORDER BY id LIMIT 26 -- 25 candidates plus one overflow probe
    ) c;

    IF jsonb_array_length(candidates) > 1 THEN
      RETURN jsonb_build_object('success', false, 'code', 'RECORD_CATEGORY_AMBIGUOUS',
        'error', 'Multiple categories match that name; specify category_id', 'candidates', candidates - 25)
        || CASE WHEN jsonb_array_length(candidates) > 25 THEN '{"candidates_truncated":true}'::jsonb ELSE '{}'::jsonb END;
    END IF;
    category_filter := (candidates->0->>'id')::uuid;
  ELSIF p_category_id IS NOT NULL THEN
    SELECT id INTO category_filter FROM public.record_categories WHERE site_id = p_site_id AND id = p_category_id;
  END IF;
  IF (p_category_name IS NOT NULL OR p_category_id IS NOT NULL) AND category_filter IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'RECORD_CATEGORY_NOT_FOUND',
      'error', 'No matching category exists in this site');
  END IF;

  RETURN (
    -- No ANN candidate cap: score only eligible rows and retain just their
    -- keys for the exact count and sort. Exactly one sort key is active.
    WITH eligible AS MATERIALIZED (
      SELECT r.id,
        CASE WHEN p_query_embedding IS NULL THEN r.created_at END AS list_created_at,
        CASE WHEN p_query_embedding IS NOT NULL THEN 1 - (r.embedding <=> p_query_embedding) END AS similarity
      FROM public.records r
      WHERE r.site_id = p_site_id AND r.deleted_at IS NULL
        AND (p_record_id IS NULL OR r.id = p_record_id)
        AND (category_filter IS NULL OR r.category_id = category_filter)
        AND (p_status IS NULL OR r.status::text = p_status)
        AND (p_title IS NULL OR strpos(lower(r.title), lower(p_title)) > 0)
        AND (p_data_filter IS NULL OR r.data @> p_data_filter)
        AND (p_query_embedding IS NULL OR r.embedding IS NOT NULL)
    ), matches AS NOT MATERIALIZED (
      SELECT * FROM eligible
      -- A zero vector yields NaN, which PostgreSQL sorts above finite floats.
      WHERE p_query_embedding IS NULL OR (similarity > 0.5 AND similarity <> 'NaN'::float8)
    ), page AS (
      SELECT * FROM matches ORDER BY similarity DESC, list_created_at DESC, id
      LIMIT p_limit OFFSET p_offset
    )
    SELECT jsonb_build_object('success', true, 'data', jsonb_build_object(
      'total', (SELECT count(*) FROM matches), 'limit', p_limit, 'offset', p_offset,
      'records', coalesce(jsonb_agg(
        (to_jsonb(r) - 'embedding') || jsonb_build_object('category', c) ||
        CASE WHEN p_query_embedding IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('similarity', p.similarity) END
        ORDER BY p.similarity DESC, p.list_created_at DESC, p.id
      ), '[]'::jsonb)
    ))
    FROM page p
    JOIN public.records r ON r.id = p.id AND r.site_id = p_site_id
    LEFT JOIN public.record_categories c ON c.id = r.category_id AND c.site_id = r.site_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.assistant_read_records(uuid,uuid,text,uuid,text,text,jsonb,vector,int,int)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assistant_read_records(uuid,uuid,text,uuid,text,text,jsonb,vector,int,int)
  TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
