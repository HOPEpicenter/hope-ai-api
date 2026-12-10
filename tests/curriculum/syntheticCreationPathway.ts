export function fixture() {
  const boundaries = [[1, 4], [5, 10], [11, 18], [19, 25], [26, 34], [35, 44], [45, 52]];
  const stages = boundaries.map(([firstWeek, lastWeek], index) => ({
    stageId: `section-${index + 1}`,
    order: index + 1,
    name: `Fictional section ${index + 1}`,
    theme: `Fictional theme ${index + 1}`,
    firstWeek,
    lastWeek
  }));
  return {
    schemaVersion: 1,
    curriculumId: "hope-creation-pathway",
    candidateVersion: "1.0.0",
    publicationStatus: "draft_not_published",
    sourceArchive: {
      filename: "fictional.zip",
      sha256: "a".repeat(64),
      masterDocuments: [
        { filename: "sample-a.docx", sha256: "b".repeat(64) },
        { filename: "sample-b.docx", sha256: "c".repeat(64) }
      ]
    },
    policyApproval: "fictional-policy",
    stages,
    modules: Array.from({ length: 52 }, (_, index) => {
      const week = index + 1;
      const stage = stages.find(item => week >= item.firstWeek && week <= item.lastWeek);
      if (!stage) throw new Error("Invalid fictional fixture");
      return {
        moduleId: `sample-${week}`,
        week,
        stageId: stage.stageId,
        title: `Fictional title ${week}`,
        primaryScripture: `Fictional reference ${week}`,
        centralTruth: `Fictional summary ${week}`,
        sourceReferences: [
          { file: "sample-a.docx", week },
          { file: "sample-b.docx", week }
        ],
        editorialStatus: week === 42 ? "correction_approved" : "metadata_verified"
      };
    }),
    editorialReview: [{
      week: 42,
      sourceFile: "sample-a.docx",
      originalSentence: "Fictional original.",
      approvedReplacement: "Fictional revision.",
      status: "owner_approved",
      approvalReference: "fictional-approval",
      note: "Fictional note."
    }]
  };
}
