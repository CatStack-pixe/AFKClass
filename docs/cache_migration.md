# Cache Migration: canonical_text Breaking Change

## Summary

PR #1 introduces `canonical_text` normalization to `question_key()`, which changes how questions are hashed for cache lookup. This is a **breaking change** that invalidates all existing cached answers.

## Impact

### Before (main branch)
```python
def question_key(question):
    data = {key: question[key] for key in ("type", "stem", "context", "complete", "images")}
    data["options"] = [option["text"] for option in question["options"]]
    # ... scope and lecture handling ...
    return hashlib.sha256(json.dumps(data, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
```

### After (PR branch)
```python
def question_key(question):
    data = {key: canonical_text(question[key]) for key in ("type", "stem", "context")}
    data["complete"] = question["complete"]
    data["images"] = question["images"]
    data["options"] = [canonical_text(option["text"]) for option in question["options"]]
    # ... scope and lecture handling ...
    return hashlib.sha256(json.dumps(data, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
```

### Consequences

1. **Cache Miss**: All previously cached questions will generate different hashes
2. **Lost Answers**: Existing AI-reviewed answers won't be reused
3. **Increased Cost**: Questions must be re-submitted to AI for review
4. **Slower Response**: Initial requests after upgrade will be slower

### Example

Question with text "答案 A" (space) vs "答案A" (no space):
- **Before**: Two different hashes → two separate cache entries → two AI reviews
- **After**: Same hash → one cache entry → one AI review

## Benefit

Prevents duplicate AI reviews for typographic variants:
- Full-width vs half-width characters (ＴＣＰ vs TCP)
- CJK spacing variations (答案 A vs 答案A)
- Different whitespace types (nbsp, regular space, zero-width)

## Migration Options

### Option A: Dual-Key Lookup (Complex, Zero Downtime)
```python
def lookup(directory, question):
    new_key = question_key_v2(question)  # With canonical_text
    path = Path(directory) / (new_key + ".json")
    if path.exists():
        return load_and_validate(path, question)
    
    # Fallback to legacy key
    legacy_key = question_key_v1(question)  # Without canonical_text
    legacy_path = Path(directory) / (legacy_key + ".json")
    if legacy_path.exists():
        result = load_and_validate(legacy_path, question)
        if result["status"] == "approve":
            # Migrate to new key
            migrate_cache_entry(legacy_path, path)
        return result
    
    return {"status": "uncertain", "reason": "script_no_reviewed_match"}
```

**Pros**: Preserves existing cache, gradual migration
**Cons**: Code complexity, maintains legacy logic indefinitely

### Option B: One-Time Migration Script (Medium Risk)
```python
# scripts/migrate_cache.py
def migrate_cache(cache_dir):
    for old_file in cache_dir.glob("*.json"):
        record = json.loads(old_file.read_text())
        question = record["question"]
        new_key = question_key(question)  # Uses canonical_text
        new_file = cache_dir / (new_key + ".json")
        old_file.rename(new_file)
```

**Pros**: Clean, maintains cache data
**Cons**: Risk of corruption if script fails mid-way, requires careful testing

### Option C: Accept Cache Invalidation (Recommended)
Document as breaking change in changelog:

```markdown
## Breaking Changes

### Cache Invalidation - canonical_text normalization

Question hashes now normalize typography (full-width, whitespace variants) to prevent 
duplicate AI reviews. **Existing cache will not be reused after this upgrade.**

This is acceptable because:
1. Prevents wasted AI reviews on spacing/encoding variants
2. Cache rebuilds naturally during normal use
3. Tool is for personal/development use with manageable cache size
4. Benefit (fewer duplicate reviews) outweighs cost (one-time rebuild)

If you have a large cache you want to preserve, run `scripts/migrate_cache.py` before 
upgrading (requires both branches checked out).
```

**Pros**: Simple, no technical debt, clear tradeoff
**Cons**: One-time cache rebuild cost

## Recommendation

**Accept cache invalidation (Option C)** because:

1. This appears to be a personal/development tool, not production infrastructure
2. The benefit (eliminating duplicate reviews) is ongoing and significant
3. The cost (one-time cache rebuild) is temporary and manageable
4. Complexity of migration (Options A/B) outweighs benefit
5. PR author likely intended this tradeoff when adding canonical_text

## Alternative: Revert canonical_text

If cache preservation is critical, remove canonical_text from question_key:

```python
def question_key(question):
    # Keep original behavior - exact text matching
    data = {key: question[key] for key in ("type", "stem", "context", "complete", "images")}
    data["options"] = [option["text"] for option in question["options"]]
    # ...
```

And apply canonical_text only for display/UI purposes, not cache keys.

**This sacrifices the deduplication benefit to preserve cache compatibility.**
