# D590: what the legacy photo tests prove on Workers

The reference is the PHP suite at `5d65939e^`. The Worker cases below are in
`test/http/media.spec.ts` (relative to `v4/`). A related assertion is not a
port of an entire PHP method. Keep all three suite rows scheduled.

| PHP method (without `test` prefix) | Worker evidence and boundary |
|---|---|
| **PhotoRepositoryTest** | |
| ADoubleSubmittedEditKeepsTheOriginal | No equivalent. D590 does not transform originals. |
| AnEditOfAPhotoDeletedMeanwhileIs404 | No edit/delete interleaving test; GET after deletion in the lifecycle test is different. |
| AnEditKeepsAFileAnotherRowUses | `deleting photo rows keeps bytes needed by another item or a pending undo`: shared-file retention on delete, not on edit. |
| AnEditKeepsAFileAPendingUndoNeeds | Same test, after the last row is removed: pending undo retains the bytes. No edit path tested. |
| AnEditRemovesAnUnusedOldFile | `validates upload batches, scoped deletion and backup round-trip`: unused full original is gone after delete, not after edit. |
| CopyFailsWhenTheOriginalIsMissing | No original-map copy on edit. Restore tests are not copy-on-edit tests. |
| ACoverReplacedInsideAnOuterTransactionGoesOnlyAfterItsCommit | `/save commits a JPEG original and rolls back a failed cover replacement (D1/R2)`: a failing D1 insert rolls back item and photo rows, keeps old R2 bytes and leaves no extra key. A subsequent committed replacement releases the old file. This tests the Worker batch, not nested PHP transactions. |
| **Ci4ItemPhotosParityTest** | |
| ThePhotoRoutesGetTheSameAnswers | Lifecycle and concurrency cases exercise add, rejection and delete. No full parity replay for cover, order, edit/rotate/crop, undo/prune or injected failures. |
| **Ci4PhotoRacesTest** | |
| ASaveWithAPhotoSurvivesAWriteDuringTheDecode | The D1/R2 `/save` case verifies original upload, not a concurrent write during decode. D590 does not decode. |
| AddsAtOnceNeverPassTheLimit | `concurrent photo adds share the last slot without stray originals (D1/R2)`: three initial JPEGs, four parallel requests for the last slot, four rounds. One JSON success and three limit errors each round; exact positions and bucket contents, delete between rounds. Uses a supported JPEG rather than converting PNG. |
| ADoubleSubmittedEditKeepsTheOriginal | No equivalent; the concurrent **add** test does not exercise concurrent edits. |
