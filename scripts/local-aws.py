"""Provision the local AWS emulator (moto) the way sst.config.ts provisions AWS:
the normalize queue, the ledger-uploads queue (each with a dead-letter queue),
the ledger bucket, and the bucket's ObjectCreated(*.csv) notification onto
ledger-uploads. Idempotent. Runs inside the moto image (boto3 is there).

usage: python local-aws.py [endpoint] [bucket]
"""
import json
import sys

import boto3

ENDPOINT = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:9324"
BUCKET = sys.argv[2] if len(sys.argv) > 2 else "angela-ledgers"
KW = dict(endpoint_url=ENDPOINT, region_name="us-east-1",
          aws_access_key_id="test", aws_secret_access_key="test")
sqs = boto3.client("sqs", **KW)
s3 = boto3.client("s3", **KW)


def ensure_queue(name, attributes):
    """Create the queue, or bring an existing one's attributes in line: SQS
    refuses a create whose attributes differ from the live queue's."""
    try:
        return sqs.create_queue(QueueName=name, Attributes=attributes)["QueueUrl"]
    except sqs.exceptions.QueueNameExists:
        url = sqs.get_queue_url(QueueName=name)["QueueUrl"]
        if attributes:
            sqs.set_queue_attributes(QueueUrl=url, Attributes=attributes)
        return url


def queue_with_dlq(name, visibility):
    dlq = ensure_queue(f"{name}-dlq", {})
    dlq_arn = sqs.get_queue_attributes(QueueUrl=dlq, AttributeNames=["QueueArn"])["Attributes"]["QueueArn"]
    url = ensure_queue(name, {
        "VisibilityTimeout": str(visibility),
        "RedrivePolicy": json.dumps({"deadLetterTargetArn": dlq_arn, "maxReceiveCount": "5"}),
    })
    arn = sqs.get_queue_attributes(QueueUrl=url, AttributeNames=["QueueArn"])["Attributes"]["QueueArn"]
    print(f"queue {name} (+ {name}-dlq)")
    return arn


queue_with_dlq("normalize", 360)
uploads_arn = queue_with_dlq("ledger-uploads", 360)

try:
    s3.create_bucket(Bucket=BUCKET)
except s3.exceptions.BucketAlreadyOwnedByYou:
    pass
s3.put_bucket_notification_configuration(Bucket=BUCKET, NotificationConfiguration={
    "QueueConfigurations": [{
        "QueueArn": uploads_arn,
        "Events": ["s3:ObjectCreated:*"],
        "Filter": {"Key": {"FilterRules": [{"Name": "suffix", "Value": ".csv"}]}},
    }],
})
print(f"bucket {BUCKET} -> ledger-uploads on ObjectCreated(*.csv)")
