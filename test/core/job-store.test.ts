import { MemoryJobStore } from "../../sim/memory";
import { jobStoreContract } from "./job-store-contract";

jobStoreContract("memory (core suite)", async () => new MemoryJobStore());
