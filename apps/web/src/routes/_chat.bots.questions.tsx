import { createFileRoute } from "@tanstack/react-router";
import { ForkBotQuestionsPage } from "../components/ForkBotQuestions";

// fork: bots
export const Route = createFileRoute("/_chat/bots/questions")({ component: ForkBotQuestionsPage });
