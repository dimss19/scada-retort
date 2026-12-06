<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::table('tn_recipe_steps', function (Blueprint $table) {
            $table->decimal('target_sv', 8, 2)->change();
        });
    }

    public function down(): void
    {
        Schema::table('tn_recipe_steps', function (Blueprint $table) {
            $table->integer('target_sv')->change();
        });
    }
};
