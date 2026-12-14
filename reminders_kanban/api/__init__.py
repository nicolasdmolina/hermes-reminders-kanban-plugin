"""Plugin router. Each feature module adds its own sub-router file here and one
include_router line below, so tickets add files instead of editing one router."""

from fastapi import APIRouter

from reminders_kanban.api import (
    agent_settings,
    attention,
    chat_card,
    chat_commands,
    chat_files,
    chat_mentions,
    chat_messages,
    chat_model,
    chat_voice,
    delegation,
    health,
    helper_setup,
    human,
    link_setup,
    occurrence,
    pickup,
    preview,
    reconciliation,
    recovery,
    recurring,
    result_files,
    snooze,
    task_chat,
    task_links,
    views,
)

router = APIRouter()
router.include_router(health.router)

router.include_router(preview.router)
router.include_router(views.router)
router.include_router(human.router)
router.include_router(link_setup.router)
router.include_router(task_links.router)
router.include_router(task_chat.router)
router.include_router(chat_messages.router)
router.include_router(chat_model.router)
router.include_router(chat_mentions.router)
router.include_router(chat_voice.router)
router.include_router(chat_files.router)
router.include_router(chat_card.router)
router.include_router(chat_commands.router)

router.include_router(delegation.router)
router.include_router(pickup.router)

router.include_router(recovery.router)
router.include_router(attention.router)
router.include_router(snooze.router)
router.include_router(occurrence.router)
router.include_router(result_files.router)

router.include_router(recurring.router)

router.include_router(reconciliation.router)

router.include_router(helper_setup.router)

router.include_router(agent_settings.router)
