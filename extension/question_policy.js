// Leave chapter assessments for the user; keep in-video quiz handling enabled.
globalThis.__afkQuestionPolicy = Object.freeze({
  videoQuiz: true,
  chapterHomework: false,
  videoQuizRandomSingleChoice: true
});
