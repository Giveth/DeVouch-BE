import { DataHandlerContext, Log } from "@subsquid/evm-processor";
import { Store } from "@subsquid/typeorm-store";
import * as EASContract from "../abi/EAS";
import {
  getAttestationData,
  removeDuplicateProjectAttestations,
} from "./utils/easHelper";
import { ProjectAttestation } from "../model";
import {
  getAttestor,
  getOrCreateAttestorOrganisation,
  getProject,
  getReferencedAttestorOrganisation,
  isAuthorizationOwner,
  updateProjectAttestationCounts,
} from "./utils/modelHelper";
import {
  describeValidationIssues,
  errorWithCause,
  getUnstorableReason,
  parseAttestationData,
} from "./utils/projectVerificationHelper";

export const handleProjectAttestation = async (
  ctx: DataHandlerContext<Store>,
  // The processor selects the log's `transactionHash` (see processor.ts), but
  // the handlers are typed with the default fields, which leave it out.
  log: Log & { transactionHash?: string }
): Promise<void> => {
  const attestedEvent = EASContract.events.Attested.decode(log);

  const { uid, schema: schemaUid, recipient } = attestedEvent;
  const issuer = attestedEvent.attestor.toLowerCase();

  const { decodedData, refUID } = await getAttestationData(
    ctx,
    log.block,
    uid,
    schemaUid
  );

  // An attestation is skipped only for what its own on-chain content is: that
  // never changes, so processing it again could not end differently. Anything
  // else (RPC, database) throws, so the batch is retried.
  const skip = (reason: string) => {
    // The hash on the log itself does not depend on the transaction having
    // been attached to it.
    const txHash = log.transactionHash ?? log.transaction?.hash ?? "unknown";
    ctx.log.warn(
      `Skipping project attestation ${uid} from ${issuer}: ${reason} (schema ${schemaUid}, block ${log.block.height}, tx ${txHash})`
    );
  };

  // Everything below up to getAttestor only reads: an attestation that is
  // skipped must leave the database untouched.
  if (!decodedData) {
    skip("data does not match the schema");
    return;
  }

  const parsed = parseAttestationData(decodedData);

  // getAttestationData only decodes with a schema whose fields pass this
  // validation whatever the data is, so a failure here is not bad input: the
  // schema check and the validation disagree. Skipping would pass over every
  // attestation of the schema, so it is thrown.
  //
  // The decoded values are left out of the message: they are whatever the
  // attester sent, and JSON.stringify throws on the BigInt of a uint field.
  if (!parsed.success) {
    throw errorWithCause(
      `Project attestation ${uid} decodes with schema ${schemaUid} but is not a project verification (${describeValidationIssues(parsed.error)})`,
      parsed.error
    );
  }
  const projectVerificationAttestation = parsed.data;

  let projectId = projectVerificationAttestation.projectId;
  let projectSource = projectVerificationAttestation.projectSource;

  if (projectVerificationAttestation.projectSource === "rf4") {
    projectId = projectVerificationAttestation.projectId.replace("rf4-", "rf-");
    projectSource = "rf";
  }

  // Checked on the normalized values: they are what gets stored.
  const unstorableReason = getUnstorableReason({
    ...projectVerificationAttestation,
    projectSource,
    projectId,
  });
  if (unstorableReason) {
    skip(unstorableReason);
    return;
  }

  // The referenced authorization must be the issuer's own.
  const referencedAuthorization = await getReferencedAttestorOrganisation(
    ctx,
    refUID
  );
  if (
    referencedAuthorization &&
    !isAuthorizationOwner(referencedAuthorization, issuer)
  ) {
    skip(
      `refUID ${refUID} is the authorization of ${referencedAuthorization.attestor.id}`
    );
    return;
  }

  const attestor = await getAttestor(ctx, issuer);

  const attestorOrganisation = await getOrCreateAttestorOrganisation(
    ctx,
    attestor,
    referencedAuthorization,
    new Date(log.block.timestamp)
  );

  if (!attestorOrganisation) {
    ctx.log.debug(
      `Attestor ${issuer} is not part of any organisation with ref UI ${refUID}`
    );
    return;
  }

  ctx.log.debug(`Processing project attestation with uid: ${uid}`);

  const project = await getProject(ctx, projectSource, projectId);

  // Delete the previous attestation
  await removeDuplicateProjectAttestations(
    ctx,
    project,
    attestorOrganisation.attestor,
    attestorOrganisation.organisation
  );

  const { vouch, comment } = projectVerificationAttestation;
  const projectAttestation = new ProjectAttestation({
    id: uid,
    vouch,
    txHash: log.getTransaction().hash,
    project,
    attestorOrganisation,
    comment,
    attestTimestamp: new Date(log.block.timestamp),
    recipient,
  });

  await ctx.store.upsert(projectAttestation);
  ctx.log.debug(
    `Upserted project attestation ${JSON.stringify(projectAttestation)}`
  );

  await updateProjectAttestationCounts(ctx, project);
};

export const handleProjectAttestationRevoke = async (
  ctx: DataHandlerContext<Store>,
  uid: string
) => {
  const attestation = await ctx.store.findOne(ProjectAttestation, {
    relations: {
      project: true,
    },
    where: {
      id: uid,
    },
  });

  ctx.log.debug(`Processing project attestation revokation with uid: ${uid}`);
  if (!attestation) {
    ctx.log.debug(`Project attestation not found for uid: ${uid}`);
    return;
  }

  await ctx.store.remove(attestation);
  ctx.log.debug(`Revoked project attestation ${JSON.stringify(attestation)}`);

  await updateProjectAttestationCounts(ctx, attestation.project);
};
